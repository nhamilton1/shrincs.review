// End-to-end reconciler regression for the advertised hold recovery: a PR currently listed as open+held is re-run
// through hygiene within one 15-minute cycle, the hold check is replaced with success and the hold label removed.
import { describe, expect, it } from "vitest";
import { loadPolicy } from "../../../checker/src/policy.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import { handleHygiene, type GithubPort, type HygieneDeps, type PrDetails, type TaskApiPort } from "../hygiene/handler.ts";
import { reconcile } from "../reconciler/handler.ts";
import type { ReconcilerDeps } from "../reconciler/ports.ts";

const policy = loadPolicy(new URL("../../..", import.meta.url).pathname);
const LEASE = "hygiene:lease-unverified";
const AUTHOR = "hygiene:author-unverified";
const FORM = "## Record\n\n```\ntask: TASK-000001\nlease: 7\nfinding: FND-000010\nreview: none\nsubject: none\n```\n\n- [x] No writes outside the `shrincsnet` organisation: neither I nor my agent created anything outside it.\n";
const MSG = "FND-000010 sec: claim\n\nbody\n\nAgent: claude-code/claude-opus-5-5\nTask: TASK-000001\nSigned-off-by: A <a@users.noreply.github.com>\n";
const FINDING = "---\nid: FND-000010\ntitle: A short claim\nclaim: The bound is loose.\nfinding_type: sec\nclaimed_severity: low\npins:\n  - {pin: PIN-R4-bip, path: SHRINCS.md}\n---\nDetails.\n";
const HEAD = "b".repeat(40);

describe("reconciler hold recovery", () => {
  it("replaces a hold check and removes its label within the advertised 30-minute interval", async () => {
    const held = new Set<string>([LEASE]);
    const checks = new Map<string, { conclusion: string; summary: string }>([["pr:5", { conclusion: "failure", summary: "reasons: lease-unverified" }]]);
    const posted: { external_id: string; conclusion: string; head_sha: string }[] = [];
    const labelChanges: { add: string[]; remove: string[] }[] = [];
    const pr: PrDetails = {
      number: 5, head_sha: HEAD, head_ref: "t/TASK-000001/7/FND-000010", title: "FND-000010 sec: a short claim summary",
      body: FORM, author_id: 42, author_login: "alice", changed_files: 1,
    };
    const github: GithubPort = {
      getPr: async () => pr,
      listCommits: async () => [{ sha: "c".repeat(40), message: MSG }],
      listFiles: async () => [{ path: "findings/FND-000010/finding.md", status: "added", bytes: 300 }],
      readFile: async (_sha, path) => (path === "findings/FND-000010/finding.md" ? FINDING : undefined),
      listApprovals: async () => [],
      prsForMergeGroup: async () => [5],
      isMaintainer: async () => false,
      postCheckRun: async (run) => {
        posted.push(run);
        checks.set(run.external_id, { conclusion: run.conclusion, summary: run.output.summary });
      },
      setLabels: async (_n, change) => {
        labelChanges.push(change);
        for (const l of change.remove) held.delete(l);
        for (const l of change.add) held.add(l);
      },
      close: async () => { throw new Error("a verified record PR must not be closed"); },
    };
    const api: TaskApiPort = {
      verifyLease: async () => ({ valid: true, reason: "ok", in_grace: false, kind: "area-review", reserved_ids: ["FND-000010"] }),
      postEvent: async () => {},
      person: async () => ({ tier: "T1", open_prs: 1 }),
      approvers: async () => [],
    };
    const hygiene: HygieneDeps = { policy, github, api, isQueueTip: async () => false, validateTree: async () => [], repoUrl: "https://github.com/example/repo" };

    let nowMs = Date.parse("2026-12-16T12:15:00Z");
    const holdSeenAt = Date.parse("2026-12-16T12:00:00Z");
    const invoked: number[] = [];
    let stored: string | undefined;
    const deps: ReconcilerDeps = {
      config: { lookbackHours: 24, maxRedeliveriesPerRun: 5, maxPages: 2, maxResyncPerRun: 10, pageSize: 100, maxIssuePages: 2 },
      broker: {
        listHookDeliveries: async () => ({ deliveries: [] }),
        redeliverHookDelivery: async () => {},
        listIssues: async ({ labels, page }) => {
          if (page !== 1 || !held.has(labels)) return [];
          return [{ number: 5, pull_request: {} }];
        },
      },
      checkpoint: { getObject: async () => stored, putObject: async (body) => void (stored = body) },
      taskApiReachable: async () => true,
      invokeHygiene: async (ev: NormalizedEvent) => {
        invoked.push(ev.pr!.number);
        await handleHygiene(ev, hygiene);
      },
      now: () => new Date(nowMs),
      sleep: async () => {},
      log: () => {},
    };

    const first = await reconcile(deps);
    expect(first.resynced).toEqual([5]);
    expect(invoked).toEqual([5]);
    expect(nowMs - holdSeenAt).toBeLessThanOrEqual(30 * 60_000);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ external_id: "pr:5", conclusion: "success", head_sha: HEAD });
    expect(checks.get("pr:5")?.conclusion).toBe("success");
    expect(checks.get("pr:5")?.summary).toContain("reasons: ok");
    expect(held.has(LEASE)).toBe(false);
    expect(labelChanges.flatMap((c) => c.remove)).toEqual(expect.arrayContaining([LEASE, AUTHOR]));

    // The label is gone, so the next 15-minute run does not re-dispatch or overwrite the successful check.
    nowMs += 15 * 60_000;
    const second = await reconcile(deps);
    expect(second.resynced).toEqual([]);
    expect(invoked).toEqual([5]);
    expect(posted).toHaveLength(1);
  });
});
