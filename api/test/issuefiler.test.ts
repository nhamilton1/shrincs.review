// broker-reporter IssueFiler (session 18): stub broker + stub GitHub; manual fallback when the broker fails.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { BUG_COMPONENTS } from "../src/bugreport.ts";
import { all } from "../src/db.ts";
import { awsRequestHandler, BrokerIssueFiler, brokerReadToken, ISSUE_SEARCH_PAGE_SIZE, issueFilerEnabled, MAX_OPEN_ISSUE_PAGES, proxyFor, type Invoker } from "../src/issuefiler.ts";
import { makeEnv } from "./helpers.ts";

const BUG = { title: "Merge queue stalls on a green record PR", component: "merge-queue", severity: "major", steps: "1. open PR", expected: "merged", actual: "stuck" };
const REPO = "shrincsnet/shrincs.review";

function stubs(opts: { permissions?: Record<string, string>; brokerFails?: boolean; open?: unknown[]; openPages?: unknown[][]; githubStatus?: number } = {}) {
  const invocations: { fn: string; payload: unknown }[] = [];
  const calls: { method: string; url: string; auth: string; body: unknown }[] = [];
  const invoker: Invoker = {
    async invoke(fn, payload) {
      invocations.push({ fn, payload });
      if (opts.brokerFails) throw new Error("AccessDeniedException");
      return { token: "ghs_stubtoken", expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: opts.permissions ?? { issues: "write" } };
    },
  };
  const fetchStub = (async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? "GET", url, auth: String(new Headers(init.headers).get("authorization")), body });
    if (opts.githubStatus) return new Response("{}", { status: opts.githubStatus });
    if (init.method === "GET") {
      if (opts.openPages) {
        const page = Number(/[?&]page=(\d+)/.exec(String(url))?.[1] ?? 1);
        return Response.json(opts.openPages[page - 1] ?? []);
      }
      return Response.json(opts.open ?? []);
    }
    if (url.endsWith("/comments")) return Response.json({ html_url: `https://github.com/${REPO}/issues/7#issuecomment-1` });
    return Response.json({ number: 42, html_url: `https://github.com/${REPO}/issues/42` });
  }) as unknown as typeof fetch;
  const filer = new BrokerIssueFiler(invoker, "shrincs-broker-reporter", REPO, { fetch: fetchStub });
  return { filer, invocations, calls };
}

async function post(filer: BrokerIssueFiler) {
  const env = makeEnv();
  env.ctx.issueFiler = filer;
  const token = await env.signIn(601, "reporter2");
  return (await (await env.req("POST", "/api/v1/reports/bug", { token, body: BUG })).json()) as Record<string, unknown>;
}

describe("BrokerIssueFiler", () => {
  it("shares a pending refresh and invalidates 401 credentials without retrying a write", async () => {
    const invoke = vi.fn(async () => ({
      token: "stub", expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: { issues: "write" },
    }));
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 401 }));
    const filer = new BrokerIssueFiler({ invoke }, "broker", REPO, { fetch: send });
    expect(await Promise.all([filer.hasIssuesWrite(), filer.hasIssuesWrite()])).toEqual([true, true]);
    expect(invoke).toHaveBeenCalledOnce();
    await expect(filer.comment(1, "test")).rejects.toThrow("401");
    expect(send).toHaveBeenCalledOnce();
    await filer.hasIssuesWrite();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("aborts an unanswered broker call and allows a new caller to refresh", async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const invoke = vi.fn<Invoker["invoke"]>().mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({ token: "stub", expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: { issues: "write" } });
    const filer = new BrokerIssueFiler({ invoke }, "broker", REPO, { timeoutMs: 100 });
    const failed = expect(filer.hasIssuesWrite()).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(100);
    await failed;
    expect(invoke.mock.calls[0]?.[2]?.aborted).toBe(true);
    expect(await filer.hasIssuesWrite()).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it("files through the broker token: no scope sent, duplicate search then create with the labels", async () => {
    const { filer, invocations, calls } = stubs();
    const j = await post(filer);
    expect(j.filed).toBe(true);
    expect(j.issue_url).toBe(`https://github.com/${REPO}/issues/42`);
    expect(invocations).toEqual([{ fn: "shrincs-broker-reporter", payload: { action: "token" } }]); // cached across calls
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET https://api.github.com/repos/${REPO}/issues?state=open&labels=bug&per_page=100`,
      `POST https://api.github.com/repos/${REPO}/issues`,
    ]);
    expect(calls.every((c) => c.auth === "Bearer ghs_stubtoken")).toBe(true);
    expect((calls[1]!.body as { labels: string[] }).labels).toEqual(["kind:platform", "bug", "reported-via-api", "component:merge-queue"]);
    const sent = String((calls[1]!.body as { body: string }).body).split("\n");
    expect(sent[0]).toBe(`**Reported by:** [\`reporter2\`](https://github.com/reporter2) (GitHub ID \`601\`) · report \`${String(j.report)}\``);
    expect(sent.at(-1)).toBe(`<!-- shrincs-report: v1 report=${String(j.report)} reporter_id=601 login=reporter2 kind=bug -->`);
  });
  it("+1s an open duplicate (pull requests ignored) through the same token", async () => {
    const dup = { number: 7, html_url: `https://github.com/${REPO}/issues/7`, title: "Bug: merge-queue: Merge queue stalls on a green record PR", labels: [{ name: "bug" }, { name: "component:merge-queue" }] };
    const pr = { ...dup, number: 8, pull_request: {} };
    const { filer, calls } = stubs({ open: [pr, dup] });
    const j = await post(filer);
    expect(j.duplicate_of).toBe(dup.html_url);
    expect(calls.at(-1)!.url).toBe(`https://api.github.com/repos/${REPO}/issues/7/comments`);
    const comment = String((calls.at(-1)!.body as { body: string }).body);
    expect(comment).toContain("+1 from `reporter2` (GitHub ID `601`)");
    expect(comment.split("\n").at(-1)).toBe(`<!-- shrincs-report-plus-one: v1 report=${String(j.report)} reporter_id=601 login=reporter2 -->`);
  });
  it("finds an open duplicate on an older page of 150 open issues", async () => {
    const filler = (number: number) => ({
      number,
      html_url: `https://github.com/${REPO}/issues/${number}`,
      title: `Bug: other: Filler issue ${number}`,
      labels: [{ name: "bug" }, { name: "component:other" }],
    });
    const page1 = Array.from({ length: ISSUE_SEARCH_PAGE_SIZE }, (_, i) => filler(1000 + i));
    const dup = { number: 7, html_url: `https://github.com/${REPO}/issues/7`, title: "Bug: merge-queue: Merge queue stalls on a green record PR", labels: [{ name: "bug" }, { name: "component:merge-queue" }] };
    const page2 = [dup, ...Array.from({ length: 49 }, (_, i) => filler(2000 + i))];
    const { filer, calls } = stubs({ openPages: [page1, page2] });
    const j = await post(filer);
    expect(j.duplicate_of).toBe(dup.html_url);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET https://api.github.com/repos/${REPO}/issues?state=open&labels=bug&per_page=${ISSUE_SEARCH_PAGE_SIZE}`,
      `GET https://api.github.com/repos/${REPO}/issues?state=open&labels=bug&per_page=${ISSUE_SEARCH_PAGE_SIZE}&page=2`,
      `POST https://api.github.com/repos/${REPO}/issues/7/comments`,
    ]);
  });
  it("bounds paging when every open-issue page is full", async () => {
    const rows = Array.from({ length: ISSUE_SEARCH_PAGE_SIZE }, (_, i) => ({
      number: i + 1,
      html_url: `https://github.com/${REPO}/issues/${i + 1}`,
      title: `Bug: other: Filler issue ${i + 1}`,
      labels: [{ name: "bug" }, { name: "component:other" }],
    }));
    const { filer, calls } = stubs({ open: rows });
    const open = await filer.searchOpenBugs();
    expect(open).toHaveLength(MAX_OPEN_ISSUE_PAGES * ISSUE_SEARCH_PAGE_SIZE);
    expect(calls).toHaveLength(MAX_OPEN_ISSUE_PAGES);
    expect(calls.at(-1)!.url).toContain(`&page=${MAX_OPEN_ISSUE_PAGES}`);
  });
  it("falls back to manual filing when the broker refuses or is unreachable", async () => {
    const { filer, calls } = stubs({ brokerFails: true });
    const j = await post(filer);
    expect(j.filed).toBe(false);
    expect(j.reason).toBe("issue-filer-unavailable");
    expect(j).not.toHaveProperty("gh_command");
    expect(calls.length).toBe(0);
  });
  it("falls back when GitHub refuses, and when the token lacks issues: write", async () => {
    expect((await post(stubs({ githubStatus: 403 }).filer)).reason).toBe("issue-filer-unavailable");
    const lacking = stubs({ permissions: { issues: "read" } });
    expect((await post(lacking.filer)).reason).toBe("github-app-lacks-issues-write");
    expect(lacking.calls.length).toBe(0);
  });
  it("is on by default when the broker is named, off with ISSUE_FILER=0 or without a broker", () => {
    expect(issueFilerEnabled({ BROKER_REPORTER_FUNCTION_NAME: "p-broker-reporter" })).toBe("p-broker-reporter");
    expect(issueFilerEnabled({ BROKER_REPORTER_FUNCTION_NAME: "p-broker-reporter", ISSUE_FILER: "0" })).toBeNull();
    expect(issueFilerEnabled({})).toBeNull();
  });
});

describe("session 20: the filing path is bounded, proxied and says why it did not file", () => {
  async function postWith(setup: (env: ReturnType<typeof makeEnv>) => void) {
    const env = makeEnv();
    setup(env);
    const token = await env.signIn(602, "reporter3");
    const t0 = Date.now();
    const j = (await (await env.req("POST", "/api/v1/reports/bug", { token, body: BUG })).json()) as Record<string, unknown>;
    return { j, ms: Date.now() - t0, env };
  }
  it("a broker invoke that never resolves falls back within the budget and still records the row and audit entry", async () => {
    let brokerSignal: AbortSignal | undefined;
    const hang: Invoker = { invoke: (_fn, _payload, signal) => {
      brokerSignal = signal;
      return new Promise(() => {});
    } };
    const filer = new BrokerIssueFiler(hang, "shrincs-broker-reporter", REPO);
    const { j, ms, env } = await postWith((e) => {
      e.ctx.issueFiler = filer;
      e.ctx.issueFilingBudgetMs = 200;
    });
    expect(ms).toBeLessThan(2_000);
    expect(brokerSignal?.aborted).toBe(true);
    expect(j.filed).toBe(false);
    expect(j.reason).toBe("issue-filer-unavailable");
    expect(all(env.ctx.db, "SELECT outcome FROM bug_reports")).toEqual([{ outcome: "manual" }]);
    expect(all(env.ctx.db, "SELECT op FROM audit WHERE op LIKE 'report.bug.%'")).toEqual([{ op: "report.bug.manual" }]);
  }, 12_000);
  it("aborts the actual GitHub POST at the shared budget, before the fetch timeout", async () => {
    let postSignal: AbortSignal | null | undefined;
    const filer = new BrokerIssueFiler({
      invoke: async () => ({ token: "stub", expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { issues: "write" } }),
    }, "reporter", REPO, {
      fetch: (async (_url, init) => {
        if (init?.method === "GET") return Response.json([]);
        postSignal = init?.signal;
        return new Promise<Response>((_, reject) => postSignal?.addEventListener("abort", () => reject(new Error("aborted"))));
      }) as typeof fetch,
    });
    const { j } = await postWith(e => {
      e.ctx.issueFiler = filer;
      e.ctx.issueFilingBudgetMs = 100;
    });
    expect(j.reason).toBe("issue-filer-unavailable");
    expect(postSignal?.aborted).toBe(true);
  });
  it("ISSUE_FILER=0 says issue-filer-disabled; no broker says issue-filer-unconfigured", async () => {
    expect((await postWith((e) => { e.ctx.issueFilerAbsence = "disabled"; })).j.reason).toBe("issue-filer-disabled");
    expect((await postWith(() => {})).j.reason).toBe("issue-filer-unconfigured");
  });
  it("picks the proxy from HTTPS_PROXY unless NO_PROXY matches", () => {
    const L = "https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/f/invocations";
    const P = "http://10.42.0.10:3128";
    expect(proxyFor(L, {})).toBeUndefined();
    expect(proxyFor(L, { HTTPS_PROXY: P })).toBe(P);
    expect(proxyFor(L, { https_proxy: P })).toBe(P);
    expect(proxyFor(L, { HTTPS_PROXY: P, NO_PROXY: "169.254.169.254,.amazonaws.com" })).toBeUndefined();
    expect(proxyFor(L, { HTTPS_PROXY: P, NO_PROXY: "lambda.us-east-1.amazonaws.com:443" })).toBeUndefined();
    expect(proxyFor(L, { HTTPS_PROXY: P, NO_PROXY: "*" })).toBeUndefined();
    expect(proxyFor(L, { HTTPS_PROXY: P, NO_PROXY: "s3.amazonaws.com,localhost" })).toBe(P);
    expect(proxyFor(L, { HTTPS_PROXY: P, NO_PROXY: "east-1.amazonaws.co" })).toBe(P);
  });
  it("the AWS request handler is a FetchHttpHandler, not the proxy-blind NodeHttpHandler", async () => {
    const h = await awsRequestHandler({ HTTPS_PROXY: "http://10.42.0.10:3128" });
    expect(h.constructor.name).toBe("FetchHttpHandler");
  });
});

describe("bug-report labels are in policy/labels.yaml", () => {
  it("bug, reported-via-api, trusted-reporter and every component:<c>", () => {
    const p = parse(readFileSync(join(__dirname, "..", "..", "policy", "labels.yaml"), "utf8")) as { namespaces: Record<string, { labels: string[] }>; plain: Record<string, unknown> };
    expect(Object.keys(p.plain)).toEqual(expect.arrayContaining(["bug", "reported-via-api", "trusted-reporter"]));
    expect(p.namespaces.component!.labels.sort()).toEqual([...BUG_COMPONENTS].sort());
  });
});

describe("brokerReadToken (Recheck tier read credential, ADR 4004 amendment)", () => {
  it("a cancelled first reader cannot interrupt another caller's refresh or poison the cache", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise<unknown>((done) => { finish = done; });
    const invoke = vi.fn<Invoker["invoke"]>(() => pending);
    const token = brokerReadToken({ invoke }, "broker");
    const first = new AbortController();
    const cancelled = expect(token(first.signal)).rejects.toBeDefined();
    const second = token();
    first.abort();
    await cancelled;
    expect(invoke.mock.calls[0]?.[2]?.aborted).toBe(false);
    finish({ token: "shared", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    expect(await second).toBe("shared");
    expect(await token()).toBe("shared");
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("forwards cancellation and never caches a late broker response", async () => {
    const controller = new AbortController();
    let brokerSignal: AbortSignal | undefined;
    let calls = 0;
    const get = brokerReadToken({
      async invoke(_, __, signal) {
        if (++calls === 1) {
          // The shared refresh owns its own signal until the last reader cancels.
          brokerSignal = signal;
          controller.abort();
        }
        return { token: `test-${calls}`, expires_at: new Date(Date.now() + 3600_000).toISOString() };
      },
    }, "broker");
    await expect(get(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(brokerSignal?.aborted).toBe(true);
    expect(await get()).toBe("test-2");
  });

  it("throws on a broker failure or a malformed answer and caches nothing", async () => {
    const failing: Invoker = { invoke: async () => { throw new Error("AccessDeniedException"); } };
    await expect(brokerReadToken(failing, "f")()).rejects.toThrow("AccessDeniedException");
    let n = 0;
    const flaky: Invoker = { invoke: async () => (++n === 1 ? { token: "ghs_x", expires_at: "not-a-date" } : { token: "ghs_ok", expires_at: new Date(Date.now() + 3600_000).toISOString() }) };
    const get = brokerReadToken(flaky, "f");
    await expect(get()).rejects.toThrow("malformed");
    expect(await get()).toBe("ghs_ok");
  });
});
