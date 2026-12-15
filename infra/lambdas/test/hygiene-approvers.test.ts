// hygiene approvers port: Co-authored-by resolution and approverInvolvement against the real Task API, feeding the
// shrincs-gate approval rule (REQ-755 / REQ-813: a maintainer OR 2 independent T3 approvals).
import { describe, expect, it } from "vitest";
import { loadPolicy } from "../../../checker/src/policy.ts";
import { AGENT, makeEnv, type TestEnv } from "../../../api/test/helpers.ts";
import { coAuthorIds, makeTaskApiPort, PeopleCache, type SnapshotPerson, type TrustedConfig } from "../hygiene/adapters.ts";
import { evaluateGate, type GateInput } from "../hygiene/gate.ts";
import type { GitHubClient } from "../lib/github.ts";
import { TaskApiClient } from "../lib/task-api.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";

const policy = loadPolicy(new URL("../../..", import.meta.url).pathname);
const trailers = (extra = "") => `proposal: add a task\n\nbody\n\nAgent: x/y\nTask: none\n${extra}Signed-off-by: A <a@b>\n`;

function clientFor(env: TestEnv): TaskApiClient {
  return new TaskApiClient({
    base: "https://api.shrincs.test", secret: async () => env.hmacKey, now: () => env.clock.now(), sleep: async () => {}, retries: 0,
    fetch: async (url, init) => {
      const u = new URL(url);
      return env.app.request(`${u.pathname}${u.search}`, init);
    },
  });
}

function port(env: TestEnv, maintainers: number[] = []) {
  const trusted = { sha: "x", policy, governance: { maintainers: maintainers.map((id) => ({ id, login: `m${id}` })), badges: [], exceptions: [], conflicts: [] } } as unknown as TrustedConfig;
  return makeTaskApiPort(clientFor(env), { repo: "shrincsnet/shrincs.review" } as GitHubClient, new PeopleCache(), trusted, { delivery: "d-1" } as NormalizedEvent);
}

async function person(env: TestEnv, id: number, login: string): Promise<string> {
  const t = await env.signIn(id, login);
  await env.req("PUT", "/api/v1/me/profile", { token: t, body: { capability: { tracks: ["cryptography"], tools: [] } } });
  return t;
}

function taskPr(approvals: GateInput["approvals"]): GateInput {
  return {
    event: "pull_request",
    pr: { number: 30, head_sha: "b".repeat(40), branch: "p/new-task", title: "proposal: add a task", body: "form", author_id: 1001, author_login: "proposer" },
    commits: [{ sha: "c".repeat(40), message: trailers() }],
    files: [{ path: "tasks/TASK-000200.md", status: "added", bytes: 500 }],
    contents: {}, author: { tier: "T2", open_prs: 1, maintainer: false }, lease: { status: "none" }, approvals, treeIssues: [],
  };
}

describe("coAuthorIds", () => {
  it("resolves noreply IDs and known logins; skips the rest", () => {
    const people = new Map<number, SnapshotPerson>([[77, { id: 77, login: "Bob", tier: "T3" }], [88, { id: 88, login: "carol", tier: "T2" }]]);
    const msg = trailers([
      "Co-authored-by: Alice <123456+alice@users.noreply.github.com>",
      "Co-authored-by: bob <bob@users.noreply.github.com>",
      "Co-authored-by: carol <carol@example.org>",
      "Co-authored-by: Stranger <s@example.org>",
      "",
    ].join("\n"));
    expect(coAuthorIds([{ message: msg }], people)).toEqual([123456, 77, 88]);
    expect(coAuthorIds([{ message: trailers() }], people)).toEqual([]);
  });
});

describe("hygiene approvers port", () => {
  it("lets two independent T3 approvals pass the gate; involved T3s do not count", async () => {
    const env = makeEnv();
    await person(env, 1001, "proposer");
    await person(env, 1002, "t3a");
    await person(env, 1003, "t3b");
    await person(env, 1004, "colleague");
    await person(env, 1005, "coauth");
    await env.internal("/internal/events", { type: "pr.opened", pr: 30, author: 1001 });
    env.ctx.db.prepare("UPDATE people SET tier = 'T3' WHERE id IN (1002, 1003, 1004, 1005)").run();
    const p = port(env);

    const commits = [{ message: trailers() }];
    const ok = await p.approvers(30, [1002, 1003], { author: 1001, commits });
    expect(ok).toEqual([{ user_id: 1002, tier: "T3", involved: false }, { user_id: 1003, tier: "T3", involved: false }]);
    expect(evaluateGate(taskPr(ok.map((a) => ({ ...a, maintainer: false }))), policy).reasons).not.toContain("approval-required");

    // A resolved co-author (noreply ID) is involved. There is no employer/funder rule any more (ADR 0019).
    const withCo = [{ message: trailers("Co-authored-by: coauth <1005+coauth@users.noreply.github.com>\n") }];
    const bad = await p.approvers(30, [1002, 1004, 1005], { author: 1001, commits: withCo });
    expect(bad.map((a) => [a.user_id, a.involved])).toEqual([[1002, false], [1004, false], [1005, true]]);
    const one = bad.filter((a) => a.user_id !== 1004);
    expect(evaluateGate(taskPr(one.map((a) => ({ ...a, maintainer: false }))), policy).reasons).toContain("approval-required");
  });

  it("fails closed: no subject means only maintainers can be uninvolved; API errors propagate", async () => {
    const env = makeEnv();
    await person(env, 1101, "m");
    await person(env, 1102, "t3");
    const p = port(env, [1101]);
    expect((await p.approvers(31, [1101, 1102])).map((a) => a.involved)).toEqual([false, true]);
    const broken = makeTaskApiPort(new TaskApiClient({ base: "https://api.shrincs.test", secret: async () => "wrong-key", retries: 0, sleep: async () => {}, fetch: async (url, init) => env.app.request(new URL(url).pathname, init) }),
      { repo: "r/r" } as GitHubClient, new PeopleCache(), { sha: "x", policy, governance: { maintainers: [], badges: [], exceptions: [], conflicts: [] } } as unknown as TrustedConfig, { delivery: "d" } as NormalizedEvent);
    await expect(broken.approvers(31, [1102], { author: 1101, commits: [] })).rejects.toThrow(/401/);
  });

  it("fails closed when the people read fails: a co-author named only by login is never dropped", async () => {
    // The fake API marks exactly the co-authors it is sent as involved, as the real one does.
    const sent: number[][] = [];
    const api = {
      approverInvolvement: async (q: { approvers: number[]; co_authors: number[] }) => {
        sent.push(q.co_authors);
        return { approvers: q.approvers.map((user_id) => ({ user_id, tier: "T3", involved: q.co_authors.includes(user_id) })) };
      },
    } as unknown as TaskApiClient;
    const trusted = { sha: "x", policy, governance: { maintainers: [], badges: [], exceptions: [], conflicts: [] } } as unknown as TrustedConfig;
    const portWith = (people: PeopleCache) => makeTaskApiPort(api, { repo: "shrincsnet/shrincs.review" } as GitHubClient, people, trusted, { delivery: "d-2" } as NormalizedEvent);
    // 1003 co-authored the PR; the trailer has no noreply ID, so only the people snapshot resolves the login.
    const commits = [{ message: trailers("Co-authored-by: t3b <t3b@example.org>\n") }];

    const up = new PeopleCache();
    up.get = async () => new Map<number, SnapshotPerson>([[1002, { id: 1002, login: "t3a", tier: "T3" }], [1003, { id: 1003, login: "t3b", tier: "T3" }]]);
    const resolved = await portWith(up).approvers(30, [1002, 1003], { author: 1001, commits });
    expect(resolved.map((a) => [a.user_id, a.involved])).toEqual([[1002, false], [1003, true]]);
    expect(evaluateGate(taskPr(resolved.map((a) => ({ ...a, maintainer: false }))), policy).reasons).toContain("approval-required");

    // The read fails: the port must fail too (the handler then counts no approval), never answer with 1003 uninvolved.
    const down = new PeopleCache();
    down.get = async () => { throw new Error("people snapshot unavailable"); };
    await expect(portWith(down).approvers(30, [1002, 1003], { author: 1001, commits })).rejects.toThrow(/people snapshot unavailable/);
    expect(sent).toEqual([[1003]]);
  });

  it("fails closed when the API answers without a boolean involved: such an approver is involved", async () => {
    const api = {
      approverInvolvement: async () => ({
        approvers: [
          { user_id: 1002, tier: "T3" },
          { user_id: 1003, tier: "T3", involved: null },
          { user_id: 1004, tier: "T3", involved: "false" },
          { user_id: 1005, tier: "T3", involved: false },
        ],
      }),
    } as unknown as TaskApiClient;
    const people = new PeopleCache();
    people.get = async () => new Map<number, SnapshotPerson>();
    const trusted = { sha: "x", policy, governance: { maintainers: [], badges: [], exceptions: [], conflicts: [] } } as unknown as TrustedConfig;
    const p = makeTaskApiPort(api, { repo: "shrincsnet/shrincs.review" } as GitHubClient, people, trusted, { delivery: "d-3" } as NormalizedEvent);
    const r = await p.approvers(30, [1002, 1003, 1004, 1005], { author: 1001, commits: [{ message: trailers() }] });
    expect(r.map((a) => [a.user_id, a.involved])).toEqual([[1002, true], [1003, true], [1004, true], [1005, false]]);
    expect(evaluateGate(taskPr(r.map((a) => ({ ...a, maintainer: false }))), policy).reasons).toContain("approval-required");
  });

  it("holders of the lease linked to the PR are involved", async () => {
    const env = makeEnv();
    const t = await person(env, 1201, "holder");
    await person(env, 1202, "author2");
    const l = (await (await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task: "unsolicited-finding" } })).json()) as { lease: { id: string } };
    await env.internal("/internal/events", { type: "pr.opened", pr: 32, author: 1202, lease: l.lease.id });
    // The branch name alone no longer ties someone else's lease to the PR; a submission row does.
    const at = env.clock.now().toISOString();
    env.ctx.db.prepare("INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, at, closing) VALUES (?, 32, 'u', 'h', ?, ?, 0)").run(l.lease.id, at, at);
    const r = await port(env).approvers(32, [1201], { author: 1202, commits: [] });
    expect(r[0]?.involved).toBe(true);
  });

  it("a branch naming another holder's lease does not make that holder involved", async () => {
    const env = makeEnv();
    const t = await person(env, 1301, "holder");
    await person(env, 1302, "author2");
    const l = (await (await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task: "unsolicited-finding" } })).json()) as { lease: { id: string } };
    await env.internal("/internal/events", { type: "pr.opened", pr: 33, author: 1302, lease: l.lease.id });
    const r = await port(env).approvers(33, [1301], { author: 1302, commits: [] });
    expect(r[0]?.involved).toBe(false);
  });
});
