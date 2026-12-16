// Regression tests for stale failing-PR obligations after a bounded close recheck (#52123): hygiene delivery IDs
// must be unique per source delivery, event, PR and evaluated head, so each waiting PR's clear reaches the API and
// redelivering the close remains an idempotent no-op. The API side is modelled here with a signed fake
// /internal/events route; rust-api/tests/hygiene-close-recheck.rs pins the real API's delivery and PR-state behavior.
import { describe, expect, it } from "vitest";
import { DELIVERY_ID_RE, verifyInternal } from "../../../checker/src/internal-hmac.ts";
import { loadPolicy } from "../../../checker/src/policy.ts";
import { makeTaskApiPort, PeopleCache, type TrustedConfig } from "../hygiene/adapters.ts";
import { handleHygiene, type GithubPort, type HygieneDeps, type PrDetails, type TaskApiPort } from "../hygiene/handler.ts";
import { fakeFetch, jsonResponse, type FakeRequest } from "../lib/fakes.ts";
import type { GitHubClient } from "../lib/github.ts";
import { TaskApiClient } from "../lib/task-api.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";

const ROOT = new URL("../../..", import.meta.url).pathname;
const policy = loadPolicy(ROOT);
const trusted = { sha: "x", policy, governance: { maintainers: [], badges: [], exceptions: [], conflicts: [] } } as unknown as TrustedConfig;
const TICK = "- [x] No writes outside the `shrincsnet` organisation: neither I nor my agent created anything outside it.\n";
const HMAC_KEY = "hygiene-recheck-test-key";

function fakeTaskApi(now: () => Date) {
  const deliveries = new Set<string>();
  const prs = new Map<number, { failing_since: string | null; updated_at: string }>();
  const route = (r: FakeRequest): Response | undefined => {
    if (r.url.pathname !== "/internal/events") return undefined;
    const verified = verifyInternal(HMAC_KEY, {
      timestamp: r.headers["x-shrincs-timestamp"],
      delivery: r.headers["x-shrincs-delivery"],
      signature: r.headers["x-shrincs-signature-256"],
    }, r.body, now());
    if (!verified.ok) return jsonResponse({ error: "unauthenticated", reason: verified.reason }, 401);
    if (deliveries.has(verified.delivery)) return jsonResponse({ error: "idempotency-conflict", reason: "duplicate-delivery" }, 409);
    deliveries.add(verified.delivery);
    const ev = JSON.parse(r.body) as { type?: string; pr?: number; checks?: string; conclusion?: string };
    const pr = ev.pr!;
    const at = now().toISOString();
    const prior = prs.get(pr);
    if (ev.type === "pr.opened") {
      const failing = ev.checks === "failing";
      prs.set(pr, { failing_since: failing ? prior?.failing_since ?? at : null, updated_at: at });
    } else if (ev.type === "pr.checks" && prior) {
      const failing = ev.conclusion === "failure";
      prs.set(pr, { failing_since: failing ? prior.failing_since ?? at : null, updated_at: at });
    }
    return jsonResponse({ delivery: verified.delivery, result: { pr } });
  };
  return { route, deliveries, prs };
}

function closeEvent(delivery: string): NormalizedEvent {
  return {
    kind: "pull_request.closed", delivery, repo: "shrincsnet/shrincs.review", sender: { id: null, login: null },
    pr: {
      number: 3, head_sha: "a".repeat(40), base_ref: "main", head_ref: "p/closed", head_repo: "shrincsnet/shrincs.review",
      title: "proposal: closed", author_id: 42, author_login: "alice", state: "closed", merged: false, merge_commit_sha: null,
    },
  };
}

describe("hygiene Task API delivery IDs", () => {
  it("are stable and bounded, and stay distinct for different PRs, heads and truncated source deliveries", async () => {
    const seen: { ev: Record<string, unknown>; delivery: string | undefined }[] = [];
    const api = {
      postEvent: async (ev: Record<string, unknown>, delivery?: string) => void seen.push({ ev, delivery }),
    } as unknown as TaskApiClient;
    const gh = { repo: "shrincsnet/shrincs.review" } as unknown as GitHubClient;
    const longDelivery = "a".repeat(100);
    const port = makeTaskApiPort(api, gh, new PeopleCache(), trusted, closeEvent(longDelivery));
    const headA = "1".repeat(40);
    const headB = "2".repeat(40);
    await port.postEvent({ type: "pr.checks", pr: 7, conclusion: "success", head_sha: headA });
    await port.postEvent({ type: "pr.checks", pr: 9, conclusion: "success", head_sha: headA });
    await port.postEvent({ type: "pr.checks", pr: 7, conclusion: "success", head_sha: headB });
    await port.postEvent({ type: "pr.checks", pr: 7, conclusion: "success", head_sha: headA });
    const ids = seen.map((x) => x.delivery!);
    expect(ids[0]).toBe(ids[3]);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) {
      expect(id).toMatch(DELIVERY_ID_RE);
      expect(id.length).toBeLessThanOrEqual(100);
    }

    // A source delivery sharing the readable 83-character prefix still differs in the digest suffix.
    const other: { delivery: string | undefined }[] = [];
    const otherApi = { postEvent: async (_ev: Record<string, unknown>, delivery?: string) => void other.push({ delivery }) } as unknown as TaskApiClient;
    const otherPort = makeTaskApiPort(otherApi, gh, new PeopleCache(), trusted, closeEvent(`${"a".repeat(99)}b`));
    await otherPort.postEvent({ type: "pr.checks", pr: 7, conclusion: "success", head_sha: headA });
    expect(other[0]!.delivery).not.toBe(ids[0]);

    // A new port for the same webhook delivery derives the same ID, so a redelivery is a no-op.
    const again: { delivery: string | undefined }[] = [];
    const againApi = { postEvent: async (_ev: Record<string, unknown>, delivery?: string) => void again.push({ delivery }) } as unknown as TaskApiClient;
    const againPort = makeTaskApiPort(againApi, gh, new PeopleCache(), trusted, closeEvent(longDelivery));
    await againPort.postEvent({ type: "pr.checks", pr: 7, conclusion: "success", head_sha: headA });
    expect(again[0]!.delivery).toBe(ids[0]);
  });
});

describe("hygiene close recheck clears stale failing-pr obligations (#52123)", () => {
  it("two waiting PRs clear through the adapter and deduplicating API; redelivering the close changes nothing", async () => {
    let now = new Date("2026-12-10T12:00:00Z");
    const server = fakeTaskApi(() => now);
    const fetch = fakeFetch(server.route);
    const client = new TaskApiClient({
      base: "https://api.shrincs.test", secret: async () => HMAC_KEY, now: () => now, sleep: async () => {}, retries: 0, fetch,
    });
    for (const pr of [7, 9]) {
      const res = await client.postEvent({ type: "pr.opened", pr, author: 42, author_login: "alice", checks: "failing" }, `open-${pr}`);
      expect(res.duplicate).toBe(false);
    }
    const rows = () => [7, 9].map((pr) => server.prs.get(pr)!);
    expect(rows().every((r) => r.failing_since !== null)).toBe(true);

    const specs = [
      { number: 7, finding: "FND-000010", head: "b".repeat(40) },
      { number: 9, finding: "FND-000011", head: "c".repeat(40) },
    ];
    const form = (finding: string) => `## Record\n\n\`\`\`\ntask: TASK-000001\nlease: 7\nfinding: ${finding}\nreview: none\nsubject: none\n\`\`\`\n\n${TICK}`;
    const findingText = (id: string) => `---\nid: ${id}\ntitle: A short claim\nclaim: The bound is loose.\nfinding_type: sec\nclaimed_severity: low\npins:\n  - {pin: PIN-R4-bip, path: SHRINCS.md}\n---\nDetails.\n`;
    const prDetails = (spec: typeof specs[number]): PrDetails => ({
      number: spec.number, head_sha: spec.head, head_ref: `t/TASK-000001/7/${spec.finding}`,
      title: `${spec.finding} sec: a short claim summary`, body: form(spec.finding),
      author_id: 42, author_login: "alice", changed_files: 1, state: "open",
    });
    const github: GithubPort = {
      getPr: async (n) => prDetails(specs.find((s) => s.number === n)!),
      listCommits: async (n) => {
        const spec = specs.find((s) => s.number === n)!;
        return [{ sha: "d".repeat(40), message: `${spec.finding} sec: claim\n\nbody\n\nAgent: claude-code/claude-opus-5-5\nTask: TASK-000001\nSigned-off-by: A <a@users.noreply.github.com>\n` }];
      },
      listFiles: async (n) => {
        const spec = specs.find((s) => s.number === n)!;
        return [{ path: `findings/${spec.finding}/finding.md`, status: "added", bytes: 300 }];
      },
      readFile: async (sha, path) => {
        const spec = specs.find((s) => s.head === sha)!;
        return path === `findings/${spec.finding}/finding.md` ? findingText(spec.finding) : undefined;
      },
      listApprovals: async () => [],
      prsForMergeGroup: async () => [],
      isMaintainer: async () => false,
      postCheckRun: async () => {},
      setLabels: async () => {},
      close: async () => {},
      listOpenPrsByAuthor: async () => [7, 9],
    };
    const event = closeEvent("close-delivery-7");
    const ghClient = { repo: "shrincsnet/shrincs.review" } as unknown as GitHubClient;
    const real = makeTaskApiPort(client, ghClient, new PeopleCache(), trusted, event);
    const api: TaskApiPort = {
      ...real,
      person: async () => ({ tier: "T1", open_prs: 1 }),
      verifyLease: async (q) => ({ valid: true, reason: "ok", in_grace: false, kind: "area-review", reserved_ids: [q.finding ?? "FND-000010"] }),
      approvers: async () => [],
    };
    const deps: HygieneDeps = { policy, github, api, isQueueTip: async () => false, validateTree: async () => [], repoUrl: "https://github.com/shrincsnet/shrincs.review" };

    const result = await handleHygiene(event, deps);
    expect(result.evaluated).toEqual([7, 9]);
    expect(rows()).toEqual([{ failing_since: null, updated_at: expect.any(String) }, { failing_since: null, updated_at: expect.any(String) }]);
    const deliveries = [...server.deliveries].filter((id) => id.startsWith("close-delivery-7-hyg-"));
    expect(deliveries).toHaveLength(2);
    for (const id of deliveries) expect(id).toMatch(DELIVERY_ID_RE);

    // Redeliver the same close webhook: both IDs are duplicates, so neither row is touched.
    const before = rows();
    now = new Date(now.getTime() + 60_000);
    const redelivered = await handleHygiene(event, deps);
    expect(redelivered.evaluated).toEqual([7, 9]);
    expect(rows()).toEqual(before);
    expect([...server.deliveries].filter((id) => id.startsWith("close-delivery-7-hyg-"))).toHaveLength(2);
  });
});
