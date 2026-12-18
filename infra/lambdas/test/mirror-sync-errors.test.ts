import { describe, expect, it } from "vitest";
import type { MirrorsConfig } from "../../../checker/src/mirrors.ts";
import { makeLogger } from "../lib/env.ts";
import { describeBrokerTokenError, logMirrorSyncErrors } from "../mirror-sync/main.ts";
import { runMirrorSyncCycle, type MirrorGitHubAdapter } from "../../mirror-worker/src/sync.ts";

const CFG: MirrorsConfig = {
  version: 1,
  mirror_org: "shrincsnet",
  defaults: {
    sync_mode: "pin",
    publish_states: ["accepted"],
    issue_fallback: true,
    draft_repro_prs: true,
    auto_second_look_on: ["invalid", "intended-behavior"],
    patch_writer: { enabled: false, max_files: 12, max_changed_lines: 400 },
  },
  mirrors: [
    {
      key: "libshrincs",
      pin_key: "libshrincs",
      source_repo: "SHRINCS/libshrincs",
      mirror_repo: "shrincsnet/review-libshrincs",
      enabled: true,
      upstream_maintainers: [],
      trusted_reviewers: [],
    },
  ],
};

function makeGithub(): MirrorGitHubAdapter {
  return {
    syncCleanBaseBranch: async ({ targetCommit }) => ({ syncedCommit: targetCommit, updated: false }),
    ensureLabels: async () => {},
    ensureWelcomeIssue: async () => ({ number: 1, created: false }),
    listPublishedFindingIds: async () => new Map(),
    openIssue: async () => ({ number: 7, url: "https://github.com/shrincsnet/review-libshrincs/issues/7" }),
    openPullRequest: async () => ({ number: 8, url: "https://github.com/shrincsnet/review-libshrincs/pull/8" }),
  };
}

describe("mirror-sync failure visibility and idempotent event delivery", () => {
  it("surfaces the broker's real GitHub error and the mirror repo in the per-mirror message", () => {
    const err = Object.assign(new Error("lambda shrincs-review-broker-mirror failed: Unhandled"), {
      name: "FunctionError",
      payload: {
        errorType: "Error",
        errorMessage:
          "GitHubError: github POST /app/installations/193715370/access_tokens -> 422: There is at least one repository that does not exist or is not accessible to the parent installation.",
      },
    });
    const described = describeBrokerTokenError("shrincsnet/review-aws-lc", err);
    expect(described.message).toContain("shrincsnet/review-aws-lc");
    expect(described.message).toContain("422");
    expect(described.message).toContain("does not exist or is not accessible");
  });

  it("keeps reconciling a mirror when POST /internal/events returns 409 duplicate-delivery, but fails on other 409s", async () => {
    const events: Array<{ findingId: string; delivery: string | null }> = [];
    const baseOpts = {
      config: CFG,
      pinsByKey: new Map([
        ["libshrincs", { pinKey: "libshrincs", sourceRepo: "SHRINCS/libshrincs", commit: "a".repeat(40) }],
      ]),
      acceptedFindings: [
        {
          findingId: "FND-000001",
          pinKey: "libshrincs",
          title: "Header length mismatch",
          severity: "high",
          findingType: "impl-bug",
          summary: "Rejects valid roots.",
          supportingReviews: 2,
        },
      ],
      siteOrigin: "https://shrincs.review",
      apiBase: "https://shrincs.review",
      internalHmacSecret: "test-secret",
      reconcile: true,
      continueOnMirrorError: true,
    };

    const dupFetch = (async (_input: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      events.push({
        findingId: JSON.parse(String(init?.body ?? "{}")).finding_id,
        delivery: headers.get("x-shrincs-delivery"),
      });
      return new Response(JSON.stringify({ error: "idempotency-conflict", reason: "duplicate-delivery" }), { status: 409 });
    }) as typeof fetch;

    const okSummary = await runMirrorSyncCycle(baseOpts, { github: makeGithub(), fetch: dupFetch });
    expect(okSummary.errors).toEqual([]);
    expect(okSummary.published).toHaveLength(1);
    expect(events).toHaveLength(1);

    const conflictFetch = (async () =>
      new Response(JSON.stringify({ error: "conflict", reason: "other-conflict" }), { status: 409 })) as typeof fetch;
    const errSummary = await runMirrorSyncCycle(baseOpts, { github: makeGithub(), fetch: conflictFetch });
    expect(errSummary.errors).toHaveLength(1);
    expect(errSummary.errors[0]?.message).toContain("409");
  });

  it("logs one structured ALERT with every failed mirror and stays quiet on a clean run", () => {
    const lines: string[] = [];
    const log = makeLogger({ lambda: "mirror-sync" }, (line) => lines.push(line));
    logMirrorSyncErrors(log, "run-1", "eventbridge.6h", { errors: [] });
    expect(lines).toHaveLength(0);

    logMirrorSyncErrors(log, "run-2", "eventbridge.6h", {
      errors: [
        { mirrorKey: "ext-aws-lc-p521", mirrorRepo: "shrincsnet/review-aws-lc", message: "broker 422" },
        { mirrorKey: "net-node", mirrorRepo: "shrincsnet/review-bitcoin-dev", message: "POST /internal/events failed (409)" },
      ],
    });
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]!) as Record<string, any>;
    expect(record.msg).toBe("ALERT mirror-sync-errors");
    expect(record.errorCount).toBe(2);
    expect(record.errors[0]).toEqual({
      mirrorKey: "ext-aws-lc-p521",
      mirrorRepo: "shrincsnet/review-aws-lc",
      message: "broker 422",
    });
  });
});
