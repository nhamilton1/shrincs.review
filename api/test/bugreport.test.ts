// Platform bug reports (session 16): POST /api/v1/reports/bug and MCP report_bug.
import { describe, expect, it, vi } from "vitest";
import { all } from "../src/db.ts";
import { appendAudit } from "../src/audit.ts";
import { attributionLine, BUG_LIMITS, fileBug, formatBody, plusOneBody, plusOneMarker, redact, reporterOf, reportMarker, validateBug, type IssueFiler } from "../src/bugreport.ts";
import { makeEnv, type TestEnv } from "./helpers.ts";

const BUG = {
  title: "POST /api/v1/leases/claim returns 500 for review tasks", component: "leases", severity: "major",
  steps: "1. next_task kind=review\n2. claim TASK-000412", expected: "201 with a lease", actual: "500 internal",
  request_ids: ["req_Ab12Cd34Ef"], task_id: "TASK-000412", endpoint: "POST /api/v1/leases/claim", http_status: "500",
  error_body: '{"error":"internal","token":"ghp_abcdefghijklmnopqrstuvwxyz0123456789"}', agent_model: "claude-opus-5-5", frequency: "always",
};
/** Obviously fake; every path that returns a report must return it redacted. */
const DUMMY_SECRET = "session_dummy_123456";
const REPORT_WITH_COOKIE = { ...BUG, actual: `500 internal (cookie=${DUMMY_SECRET})` };

function filingGate() {
  let resolve!: () => void;
  const promise = new Promise<void>(open => { resolve = open; });
  return { resolve, promise };
}

function expectRedactedCookie(output: unknown) {
  expect(output).toContain("[removed: cookie or session]");
  expect(output).not.toContain(DUMMY_SECRET);
}

class FakeFiler implements IssueFiler {
  write = true;
  issues: { number: number; url: string; title: string; labels: string[]; body: string }[] = [];
  comments: { issue: number; body: string }[] = [];
  async hasIssuesWrite() { return this.write; }
  async searchOpenBugs() { return this.issues; }
  async create(title: string, body: string, labels: string[]) {
    const number = this.issues.length + 1;
    const url = `https://github.com/shrincsnet/shrincs.review/issues/${number}`;
    this.issues.push({ number, url, title, labels, body });
    return { number, url };
  }
  async comment(issue: number, body: string) { this.comments.push({ issue, body }); return { url: `x#${this.comments.length}` }; }
}

async function setup(): Promise<{ env: TestEnv; token: string; filer: FakeFiler }> {
  const env = makeEnv();
  const filer = new FakeFiler();
  env.ctx.issueFiler = filer;
  const token = await env.signIn(501, "reporter1");
  return { env, token, filer };
}

describe("bug report validation and redaction", () => {
  it("rejects missing, unknown and over-long fields and bad enums", () => {
    expect(() => validateBug({ ...BUG, title: undefined })).toThrow(/title required/);
    expect(() => validateBug({ ...BUG, extra: "x" })).toThrow(/unknown field/);
    expect(() => validateBug({ ...BUG, component: "nope" })).toThrow(/component/);
    expect(() => validateBug({ ...BUG, steps: "x".repeat(4001) })).toThrow(/steps/);
    expect(() => validateBug({ ...BUG, urls: ["https://github.com/bitcoin/bips/pull/2407"] })).toThrow(/shrincsnet/);
  });
  it("strips tokens, keys, cookies, emails and says what it removed", () => {
    const { clean, removed } = redact(validateBug({ ...BUG, environment: "me@example.com cookie=abcdef123456 Bearer abcdefghijklmnopqrstuvwxyz", steps: "-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----" }));
    const all = JSON.stringify(clean);
    for (const bad of ["ghp_abc", "me@example.com", "abcdef123456", "MIIabc", "abcdefghijklmnopqrstuvwxyz"]) expect(all).not.toContain(bad);
    expect(removed.map((r) => r.kind)).toEqual(expect.arrayContaining(["GitHub token", "email address", "private key block", "cookie or session"]));
  });
  it("strips AWS keys, JWTs, secrets objects, long hex and seed phrases, and says where", () => {
    const aws = "AKIA" + "DUMMY".repeat(3) + "0";
    const jwt = ["eyJdummyheader00", "eyJdummypayload0", "dummysignature0"].join(".");
    const hex = "0123456789abcdef".repeat(4);
    const seed = "zqx zqy zqz zqw zqv zqu zqt zqs zqr zqp zqo zqn"; // 12 nonsense words: seed-phrase shape, no key material
    const { clean, removed } = redact(validateBug({
      ...BUG,
      expected: `201 with a lease; the id was ${hex}`,
      environment: seed,
      actual: `${aws} then ${aws} again`,
      error_body: `{"secrets":{"pk":"dummy"},"jwt":"${jwt}","aws":"${aws}"}`,
    }));
    const fields = JSON.stringify(clean);
    for (const bad of [aws, jwt, hex, "dummy", "zqx zqy zqz"]) expect(fields).not.toContain(bad);
    expect(removed).toEqual(expect.arrayContaining([
      { field: "actual", kind: "AWS access key", count: 2 },
      { field: "error_body", kind: "AWS access key", count: 1 },
      { field: "error_body", kind: "JWT", count: 1 },
      { field: "error_body", kind: "secrets object", count: 1 },
      { field: "expected", kind: "long hex secret", count: 1 },
      { field: "environment", kind: "seed phrase", count: 1 },
    ]));
    expect(removed).toHaveLength(6);
  });
  it("defangs external mentions, cross-repo #refs and clickable upstream PR/issue URLs in formatted issue bodies", () => {
    const clean = validateBug({
      ...BUG,
      steps: "Checked @murchandamus, bitcoin/bips#2407, and https://github.com/bitcoin/bips/pull/2407 vs shrincsnet/shrincs.review#12",
    });
    const body = formatBody(clean, { reported_at: "2026-12-14T21:00:00Z", protocol_version: "0.3.5", protocol_sha256: "abc", release: "dev", reporter: "reporter1", requests: [] }, []);
    expect(body).toContain("@\u200bmurchandamus");
    expect(body).toContain("bitcoin/bips#\u200b2407");
    expect(body).toContain("`https://github.com/bitcoin/bips/pull/2407`");
    expect(body).toContain("shrincsnet/shrincs.review#12");
  });
  it("does not redact ordinary 12-24 word lowercase English prose as a seed phrase, but still redacts BIP-39 mnemonics (#37375)", () => {
    const prose16 = "result came after the release and reversal was still true for the second check today here";
    const prose12 = "the api call returned error status after the lease check failed again";
    const prose15 = "the server did not return any error body with the status code from the api";
    const bip39_12 = "abandon ability able about above absent absorb abstract absurd abuse access accident";
    const bip39_24 = `${bip39_12} account accuse achieve acid acoustic acquire across act action actor actress actual`;
    const { clean, removed } = redact(validateBug({
      ...BUG,
      steps: prose16,
      expected: prose12,
      actual: prose15,
      environment: bip39_12,
      workaround: bip39_24,
    }));
    expect(clean.steps).toBe(prose16);
    expect(clean.expected).toBe(prose12);
    expect(clean.actual).toBe(prose15);
    expect(clean.environment).toBe("[removed: seed phrase]");
    expect(clean.workaround).toBe("[removed: seed phrase]");
    expect(removed.filter((r) => r.kind === "seed phrase")).toEqual([
      { field: "environment", kind: "seed phrase", count: 1 },
      { field: "workaround", kind: "seed phrase", count: 1 },
    ]);
  });
});

describe("POST /api/v1/reports/bug", () => {
  it("joins concurrent retries but conflicts on a different raw body while creation is pending", async () => {
    const { env, token, filer } = await setup();
    const started = filingGate(), release = filingGate();
    const create = filer.create.bind(filer);
    filer.create = async (...args) => {
      started.resolve();
      await release.promise;
      return create(...args);
    };
    const post = (body = JSON.stringify(BUG)) => env.req("POST", "/api/v1/reports/bug", { token, key: "same-report", body });
    const first = post();
    await started.promise;
    const retry = post();
    const conflict = await post(` ${JSON.stringify(BUG)}`);
    release.resolve();
    expect(conflict.status).toBe(409);
    expect((await retry).headers.get("Idempotent-Replayed")).toBe("true");
    expect(await (await retry).text()).toBe(await (await first).text());
    expect(filer.issues).toHaveLength(1);
    expect(all(env.ctx.db, "SELECT outcome FROM bug_reports")).toEqual([{ outcome: "filed" }]);
  });
  it("does not repeat an uncertain issue creation or tell the caller to retry every second", async () => {
    const { env, token, filer } = await setup();
    const post = () => env.req("POST", "/api/v1/reports/bug", { token, key: "lost-reply", body: JSON.stringify(BUG) });
    env.ctx.db.exec(`CREATE TRIGGER lose_reply BEFORE UPDATE ON idempotency
      BEGIN SELECT RAISE(FAIL, 'cannot settle'); END`);
    expect((await post()).status).toBe(503);
    env.ctx.db.exec("DROP TRIGGER lose_reply");
    // The previous server replays SQLite status and JSON directly after rollback.
    const row = env.ctx.db.prepare("SELECT status, body FROM idempotency WHERE key = 'lost-reply'").get()!;
    expect(row.status).toBe(503);
    expect(JSON.parse(String(row.body))).toMatchObject({ error: "unavailable", reason: "mutation-outcome-unknown" });
    const retry = await post();
    expect(retry.status).toBe(503);
    expect(retry.headers.get("retry-after")).toBeNull();
    expect(await retry.json()).toEqual({ error: "unavailable", reason: "mutation-outcome-unknown" });
    expect(filer.issues).toHaveLength(1);
  });
  it("replays the same manual receipt for the original REST key and retries only with a fresh key", async () => {
    const { env, token, filer } = await setup();
    const search = filer.searchOpenBugs.bind(filer);
    let failOnce = true;
    filer.searchOpenBugs = async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error("search 502");
      }
      return search();
    };
    const post = (key: string) => env.req("POST", "/api/v1/reports/bug", { token, key, body: BUG });
    const first = await post("manual-retry-original");
    expect(first.status).toBe(200);
    const receipt = (await first.json()) as Record<string, unknown>;
    expect(receipt).toMatchObject({
      status: "manual", filed: false, reason: "issue-filer-unavailable",
      outcome_uncertain: false, retryable: true,
    });
    expect(String(receipt.operator_step)).toContain("fresh Idempotency-Key");
    expect(String(receipt.operator_step)).toContain("replays this receipt");
    expect(filer.issues).toHaveLength(0);
    expect(all(env.ctx.db, "SELECT outcome FROM bug_reports")).toEqual([{ outcome: "manual" }]);

    const replay = await post("manual-retry-original");
    expect(replay.status).toBe(200);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await replay.json()).toEqual(receipt);
    expect(filer.issues).toHaveLength(0);
    expect(all(env.ctx.db, "SELECT id, outcome FROM bug_reports")).toEqual([{ id: receipt.report, outcome: "manual" }]);

    const retried = await post("manual-retry-fresh");
    expect(retried.headers.get("Idempotent-Replayed")).toBeNull();
    const filed = (await retried.json()) as Record<string, unknown>;
    expect(filed).toMatchObject({ status: "filed", filed: true, issue_number: 1 });
    expect(filed.report).not.toBe(receipt.report);
    expect(filer.issues).toHaveLength(1);
    expect(all(env.ctx.db, "SELECT outcome FROM bug_reports ORDER BY id")).toHaveLength(2);
  });
  it("reserves both daily limits before any concurrent provider can finish", async () => {
    const { env, filer } = await setup();
    const submit = (person: number, i: number) => fileBug(env.ctx, person, { ...BUG, title: `problem${i}` }, `req_${i}`, filer);
    const mine = await Promise.allSettled(Array.from({ length: BUG_LIMITS.perPersonPerDay + 5 }, (_, i) => submit(501, i)));
    expect(mine.filter(r => r.status === "fulfilled")).toHaveLength(BUG_LIMITS.perPersonPerDay);
    const global = await Promise.allSettled(Array.from({ length: BUG_LIMITS.globalPerDay }, (_, i) => submit(600 + i, 1000 + i)));
    expect(global.filter(r => r.status === "rejected")).toHaveLength(BUG_LIMITS.perPersonPerDay);
    expect(filer.issues).toHaveLength(BUG_LIMITS.globalPerDay);
  });
  it("retries only settlement after a transient DB failure; a persistent failure still returns and replays the issue", async () => {
    const { env, token, filer } = await setup();
    const create = filer.create.bind(filer);
    filer.create = async (...args) => {
      const issue = await create(...args);
      vi.spyOn(env.ctx.db, "exec").mockImplementationOnce(() => { throw new Error("SQLITE_BUSY"); });
      return issue;
    };
    const post = (key: string) => env.req("POST", "/api/v1/reports/bug", { token, key, body: { ...BUG, title: key } });
    expect(await (await post("transient")).json()).toMatchObject({ filed: true, issue_number: 1 });
    expect(all(env.ctx.db, "SELECT outcome, issue_url FROM bug_reports")).toEqual([{ outcome: "filed", issue_url: filer.issues[0]!.url }]);
    env.ctx.db.exec("CREATE TRIGGER fail_settlement BEFORE UPDATE ON bug_reports BEGIN SELECT RAISE(ABORT, 'failed'); END");
    const second = await (await post("persistent")).json();
    expect(second).toMatchObject({ filed: true, issue_number: 2, issue_url: filer.issues[1]!.url });
    expect(await (await post("persistent")).json()).toEqual(second);
    expect(filer.issues).toHaveLength(2);
    expect(all(env.ctx.db, "SELECT op FROM audit WHERE op LIKE 'report.bug.%'")).toEqual([{ op: "report.bug.filed" }]);
  });
  it("needs auth", async () => {
    const { env } = await setup();
    expect((await env.req("POST", "/api/v1/reports/bug", { body: BUG })).status).toBe(401);
  });
  it("files an issue with labels and server facts, then +1s a near-identical one", async () => {
    const { env, token, filer } = await setup();
    const r = await env.req("POST", "/api/v1/reports/bug", { token, body: BUG });
    expect(r.status).toBe(200);
    const j = (await r.json()) as Record<string, unknown>;
    expect(j).toMatchObject({ status: "filed", filed: true, issue_number: 1 });
    const issue = filer.issues[0];
    expect(issue?.labels).toEqual(["kind:platform", "bug", "reported-via-api", "component:leases"]);
    expect(issue?.title).toBe("bug: leases: POST /api/v1/leases/claim returns 500 for review tasks");
    expect(issue?.body).toContain("`reporter1`");
    expect(issue?.body).toContain("req_Ab12Cd34Ef");
    expect(issue?.body).not.toContain("ghp_");
    expect(issue?.body).toMatch(/Redacted before filing/);
    const dup = (await (await env.req("POST", "/api/v1/reports/bug", { token, body: { ...BUG, title: "POST /api/v1/leases/claim returns 500 for review tasks!" } })).json()) as Record<string, unknown>;
    expect(dup).toMatchObject({ status: "plus-one", filed: false, duplicate_of: issue?.url });
    expect(filer.comments.length).toBe(1);
    const again = (await (await env.req("POST", "/api/v1/reports/bug", { token, body: BUG })).json()) as Record<string, unknown>;
    expect(again).toMatchObject({ status: "plus-one", filed: false, duplicate_of: issue?.url, comment_url: null });
    expect(String(again.comment_skipped)).toMatch(/rate-limited/);
    expect(again.comment_url).toBeNull();
    expect(filer.comments.length).toBe(1);
    expect(all(env.ctx.db, "SELECT op FROM audit WHERE op LIKE 'report.bug.%'").length).toBe(3);
  });
  it("redacts the +1 comment and the filed body", async () => {
    const { env, token, filer } = await setup();
    const file = () => env.req("POST", "/api/v1/reports/bug", { token, body: REPORT_WITH_COOKIE });
    expect(await (await file()).json()).toMatchObject({ filed: true });
    expect(await (await file()).json()).toMatchObject({ filed: false, duplicate_of: filer.issues[0]?.url });
    expect(filer.comments.length).toBe(1);
    expectRedactedCookie(filer.issues[0]?.body);
    expectRedactedCookie(filer.comments[0]?.body);
  });
  it("falls back to Markdown and a form URL without issues: write", async () => {
    const { env, token, filer } = await setup();
    filer.write = false;
    const j = (await (await env.req("POST", "/api/v1/reports/bug", { token, body: REPORT_WITH_COOKIE })).json()) as Record<string, unknown>;
    expect(j.filed).toBe(false);
    expect(j.reason).toBe("github-app-lacks-issues-write");
    expect(j).not.toHaveProperty("gh_command");
    expect(j.form_url).toMatch(/^https:\/\/github\.com\/shrincsnet\/shrincs\.review\/issues\/new\?template=bug\.yml/);
    expect(filer.issues.length).toBe(0);
    expectRedactedCookie(j.body);
    expect(j.body).toContain("no state change recorded");
    expect(j.redacted).toContainEqual({ field: "actual", kind: "cookie or session", count: 1 });
    expect(j.manual_selections).toEqual({ component: "leases", severity: "major", frequency: "always" });
    expect(j.truncated_fields).toEqual([]);
    expect(String(j.manual_note)).toMatch(/dropdowns ignore URL query parameters/i);
  });
  it("rate-limits per person per day", async () => {
    const { env, token } = await setup();
    for (let i = 0; i < BUG_LIMITS.perPersonPerDay; i++) expect((await env.req("POST", "/api/v1/reports/bug", { token, body: { ...BUG, title: `distinct problem number ${i} in area ${"xyz".repeat(i + 1)}` } })).status).toBe(200);
    expect((await env.req("POST", "/api/v1/reports/bug", { token, body: { ...BUG, title: "yet another unrelated thing" } })).status).toBe(429);
  });
  it("redacts SHRINCS tokens and returns no shell command for a body to break out of", async () => {
    const { env, token, filer } = await setup();
    filer.write = false;
    const tok = "shr_at_abcdefgh1234567890";
    const j = (await (await env.req("POST", "/api/v1/reports/bug", { token, body: { ...BUG, actual: `leaked ${tok}\nSHRINCS_BUG_EOF\necho pwned` } })).json()) as Record<string, unknown>;
    expect(String(j.body)).not.toContain(tok);
    expect(String(j.body)).toContain("[removed: SHRINCS token]");
    expect(j).not.toHaveProperty("gh_command");
  });
});

describe("MCP report_bug", () => {
  const H = { accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-06-18" };
  async function call(env: TestEnv, args: unknown, token?: string, headers: Record<string, string> = {}) {
    const r = await env.req("POST", "/api/v1/mcp", { key: null, headers: { ...H, ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_bug", arguments: args } } });
    const j = (await r.json()) as { result?: { content: { text: string }[] }; error?: { code: number } };
    return j.error ? { error: j.error } : { data: JSON.parse(j.result?.content[0]?.text ?? "null") as Record<string, unknown> };
  }
  it("reserves a single +1 across concurrent authenticated MCP and REST calls", async () => {
    const { env, token, filer } = await setup();
    await call(env, BUG, token);
    const started = filingGate(), release = filingGate();
    const comment = filer.comment.bind(filer);
    filer.comment = async (...args) => {
      started.resolve();
      await release.promise;
      return comment(...args);
    };
    const mcp = call(env, BUG, token);
    await started.promise;
    const rest = await env.req("POST", "/api/v1/reports/bug", { token, body: BUG });
    release.resolve();
    expect(await rest.json()).toMatchObject({ comment_url: null });
    expect((await mcp).data).toMatchObject({ comment_url: "x#1" });
    expect(filer.comments).toHaveLength(1);
  });
  it("without auth preserves request IDs without audit enrichment or shell output", async () => {
    const { env, filer, token } = await setup();
    appendAudit(env.ctx.db, { at: env.ctx.now().toISOString(), actor: "u501", op: "test.recorded", object: "TASK-000412", request_id: BUG.request_ids[0]! });
    const r = await call(env, BUG);
    expect(r.data).toMatchObject({ filed: false });
    expect(String(r.data?.body)).toContain("### Steps to reproduce");
    expect(r.data).not.toHaveProperty("gh_command");
    expect(r.data?.body).toContain("req_Ab12Cd34Ef");
    expect(r.data?.body).not.toContain("no state change recorded");
    expect(r.data?.body).not.toContain("test.recorded");
    expect(r.data?.form_url).toMatch(/^https:\/\/github\.com\/shrincsnet\/shrincs\.review\/issues\/new\?template=bug\.yml/);
    expect(filer.issues.length).toBe(0);
    await call(env, BUG, token);
    expect(filer.issues[0]?.body).toContain("test.recorded");
  });
  it("previews, redacted, for a cookie alone; a bearer files", async () => {
    const { env, token, filer } = await setup();
    const { cookie } = await env.browserSignIn(502, "reporter2");
    const preview = await call(env, REPORT_WITH_COOKIE, undefined, { cookie });
    expect(preview.data).toMatchObject({ filed: false });
    expect(filer.issues.length).toBe(0);
    expectRedactedCookie(preview.data?.body);
    expect(preview.data).not.toHaveProperty("gh_command");
    expect(preview.data?.redacted).toEqual(expect.arrayContaining([{ field: "actual", kind: "cookie or session", count: 1 }]));
    expect((await call(env, REPORT_WITH_COOKIE, token, { cookie })).data).toMatchObject({ filed: true });
    expect(filer.issues.length).toBe(1);
    expect(filer.issues[0]?.body).toContain("`reporter1`");
    expectRedactedCookie(filer.issues[0]?.body);
  });
  it("with a bearer files through the API path; bad input is InvalidParams", async () => {
    const { env, token, filer } = await setup();
    expect((await call(env, BUG, token)).data).toMatchObject({ filed: true });
    expect(filer.issues.length).toBe(1);
    expect((await call(env, { ...BUG, severity: "huge" }, token)).error?.code).toBe(-32602);
  });
  it("lists the report-bug prompt", async () => {
    const { env } = await setup();
    const r = await env.req("POST", "/api/v1/mcp", { key: null, headers: H, body: { jsonrpc: "2.0", id: 2, method: "prompts/get", params: { name: "report-bug", arguments: {} } } });
    expect(JSON.stringify(await r.json())).toContain("X-Request-Id");
  });

  it("supports kind='feature' with suggestion (optional expected/actual), feature: title prefix, and enhancement labels + dedupe", async () => {
    const { env, token, filer } = await setup();
    const featureBody = {
      kind: "feature",
      title: "Return open PR link directly from POST /api/v1/pulls",
      component: "api",
      severity: "minor",
      suggestion: "Allow fork-only fine-grained tokens to open and link contributor PRs in one call without browser interaction.",
    };
    expect(() => validateBug({ ...featureBody, suggestion: undefined })).toThrow(/suggestion required/);
    // Preview without auth uses feature: prefix and kind:platform + enhancement labels.
    const preview = await env.req("POST", "/api/v1/mcp", {
      key: null,
      headers: H,
      body: { jsonrpc: "2.0", id: 91, method: "tools/call", params: { name: "report_bug", arguments: featureBody } },
    });
    const previewJson = JSON.parse(((await preview.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text) as Record<string, unknown>;
    expect(previewJson).toMatchObject({
      filed: false,
      kind: "feature",
      title: "feature: api: Return open PR link directly from POST /api/v1/pulls",
      labels: ["kind:platform", "enhancement", "component:api"],
      manual_selections: { component: "api" },
      truncated_fields: [],
    });
    expect(String(previewJson.manual_note)).toMatch(/dropdowns ignore URL query parameters/i);
    expect(String(previewJson.form_url)).toMatch(/^https:\/\/github\.com\/shrincsnet\/shrincs\.review\/issues\/new\?template=feature\.yml/);
    expect(String(previewJson.form_url)).toContain("component=api");
    expect(String(previewJson.form_url)).toContain("suggestion=Allow+fork-only");
    expect(String(previewJson.body)).toContain("### Suggestion");

    // Authenticated REST POST files with feature: prefix and ["kind:platform", "enhancement", "component:api"].
    const first = await env.req("POST", "/api/v1/reports/bug", { token, body: featureBody });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      filed: true,
      issue_number: 1,
      title: "feature: api: Return open PR link directly from POST /api/v1/pulls",
    });
    expect(filer.issues[0]).toMatchObject({
      title: "feature: api: Return open PR link directly from POST /api/v1/pulls",
      labels: ["kind:platform", "enhancement", "component:api"],
    });
    expect(filer.issues[0]?.body).toContain("### Suggestion");

    // Near-duplicate feature report deduplicates against open enhancement issues (not open bug issues) and posts +1.
    const token2 = await env.signIn(509, "reporter9");
    const dup = await env.req("POST", "/api/v1/reports/bug", {
      token: token2,
      body: { ...featureBody, suggestion: "Same workflow bottleneck encountered on autopilot runs." },
    });
    expect(dup.status).toBe(200);
    expect(await dup.json()).toMatchObject({ filed: false, issue_number: 1 });
    expect(filer.comments[0]?.body).toContain("**Suggestion:** Same workflow bottleneck");
  });

  it("retains >600-char steps/actual when within the 3600-char URL budget and reports truncated_fields when over budget (#37084, #37251)", async () => {
    const { env } = await setup();
    const steps667 = "step ".repeat(133) + "end";
    const actual844 = "act! ".repeat(168) + "done";
    const fitsRes = await call(env, {
      ...BUG,
      frequency: undefined,
      steps: steps667,
      actual: actual844,
    });
    expect(fitsRes.data?.manual_selections).toEqual({ component: "leases", severity: "major" });
    expect(fitsRes.data?.truncated_fields).toEqual([]);
    expect(String(fitsRes.data?.manual_note)).toMatch(/dropdowns ignore URL query parameters/i);
    expect(String(fitsRes.data?.manual_note)).not.toMatch(/shortened or omitted/i);
    const fitsUrl = new URL(String(fitsRes.data?.form_url));
    expect(fitsUrl.toString().length).toBeLessThanOrEqual(3600);
    expect(fitsUrl.searchParams.get("steps")).toBe(steps667);
    expect(fitsUrl.searchParams.get("actual")).toBe(actual844);

    const steps1800 = "step-line ".repeat(180).trim();
    const expected1200 = "exp-line ".repeat(140).trim();
    const actual1800 = "act-line ".repeat(180).trim();
    const workaround400 = "work-line ".repeat(45).trim();
    const overRes = await call(env, {
      ...BUG,
      steps: steps1800,
      expected: expected1200,
      actual: actual1800,
      workaround: workaround400,
    });
    const overUrl = String(overRes.data?.form_url);
    expect(overUrl.length).toBeLessThanOrEqual(3600);
    expect(overRes.data?.truncated_fields).toEqual(
      expect.arrayContaining(["steps", "expected", "actual", "workaround"]),
    );
    expect(String(overRes.data?.manual_note)).toMatch(/copy the full text from body/i);
    expect(String(overRes.data?.body)).toContain(steps1800);
    expect(String(overRes.data?.body)).toContain(actual1800);
  });

  it("marks outcome_uncertain with check_url when failure happens after create or comment is dispatched, but not before (#37243)", async () => {
    const { env } = await setup();

    // 1. Failure during search (before any write dispatch): outcome is NOT uncertain, check_url is present, and retryable is true.
    const searchFailFiler: IssueFiler = {
      hasIssuesWrite: async () => true,
      searchOpenBugs: async () => { throw new Error("search 502"); },
      create: vi.fn(async () => ({ number: 1, url: "https://github.com/shrincsnet/shrincs.review/issues/1" })),
      comment: vi.fn(async () => ({ url: "x#1" })),
    };
    const beforeWrite = await fileBug(env.ctx, 501, BUG, "req_search_fail", searchFailFiler);
    expect(beforeWrite).toMatchObject({
      status: "manual",
      filed: false,
      reason: "issue-filer-unavailable",
      outcome_uncertain: false,
      retryable: true,
    });
    expect(String(beforeWrite.report)).toMatch(/^BUG-/);
    expect(String(beforeWrite.form_url)).toMatch(/^https:\/\/github\.com\/shrincsnet\/shrincs\.review\/issues\/new\?template=bug\.yml/);
    expect(String(beforeWrite.check_url)).toContain("github.com/shrincsnet/shrincs.review/issues");
    expect(String(beforeWrite.operator_step)).toContain(String(beforeWrite.check_url));
    expect(String(beforeWrite.operator_step)).toMatch(/Retry this report/);

    // 2. Failure after issues.create is dispatched: outcome_uncertain: true + check_url + warning in operator_step.
    const createFailFiler: IssueFiler = {
      hasIssuesWrite: async () => true,
      searchOpenBugs: async () => [],
      create: async () => { throw new Error("gateway timeout after POST"); },
      comment: vi.fn(async () => ({ url: "x#1" })),
    };
    const afterCreate = await fileBug(env.ctx, 501, BUG, "req_create_fail", createFailFiler);
    expect(afterCreate).toMatchObject({
      status: "manual",
      filed: false,
      reason: "issue-filer-unavailable",
      outcome_uncertain: true,
      retryable: false,
    });
    const createCheckUrl = new URL(String(afterCreate.check_url));
    expect(createCheckUrl.origin + createCheckUrl.pathname).toBe(`https://github.com/${env.ctx.config.contentRepo}/issues`);
    expect(createCheckUrl.searchParams.get("q")).toContain("is:issue is:open");
    expect(createCheckUrl.searchParams.get("q")).toContain(String(afterCreate.title));
    expect(String(afterCreate.operator_step)).toContain(String(afterCreate.check_url));
    expect(String(afterCreate.operator_step)).toMatch(/may have already succeeded/i);

    // 3. Failure after issues.comment is dispatched on a duplicate: outcome_uncertain: true + check_url.
    const commentFailFiler: IssueFiler = {
      hasIssuesWrite: async () => true,
      searchOpenBugs: async () => [{
        number: 42,
        url: `https://github.com/${env.ctx.config.contentRepo}/issues/42`,
        title: String(afterCreate.title),
        labels: ["bug", `component:${BUG.component}`],
      }],
      create: vi.fn(async () => ({ number: 99, url: "unused" })),
      comment: async () => { throw new Error("gateway timeout after comment POST"); },
    };
    const afterComment = await fileBug(env.ctx, 501, BUG, "req_comment_fail", commentFailFiler);
    expect(afterComment).toMatchObject({
      status: "manual",
      filed: false,
      reason: "issue-filer-unavailable",
      outcome_uncertain: true,
      retryable: false,
    });
    expect(String(afterComment.check_url)).toBe(String(afterCreate.check_url));
    expect(String(afterComment.operator_step)).toContain(String(afterComment.check_url));
    expect(String(afterComment.operator_step)).toMatch(/may have already succeeded/i);
  });
});

describe("reporter attribution (bug credits)", () => {
  const FEATURE = { kind: "feature", title: "Return open PR link directly from POST /api/v1/pulls", component: "api", severity: "minor", suggestion: "One call, no browser." };
  const lines = (body: unknown) => String(body).split("\n");

  it("formats the attribution line and both markers exactly", () => {
    const r = reporterOf(501, "reporter-1");
    expect(attributionLine(r, "BUG-abc")).toBe("**Reported by:** [`reporter-1`](https://github.com/reporter-1) (GitHub ID `501`) · report `BUG-abc`");
    expect(reportMarker(r, "BUG-abc", "bug")).toBe("<!-- shrincs-report: v1 report=BUG-abc reporter_id=501 login=reporter-1 kind=bug -->");
    expect(reportMarker(r, "BUG-abc", "feature")).toBe("<!-- shrincs-report: v1 report=BUG-abc reporter_id=501 login=reporter-1 kind=feature -->");
    expect(plusOneMarker(r, "BUG-abc")).toBe("<!-- shrincs-report-plus-one: v1 report=BUG-abc reporter_id=501 login=reporter-1 -->");
  });

  it("falls back to `u<id>` without a link for anything that is not a GitHub login", () => {
    for (const bad of [null, undefined, "", "-lead", "has space", "a".repeat(40), "x](https://evil)", "a`b", "x-->", "@someone", "名前"]) {
      const r = reporterOf(77, bad);
      expect(r.login).toBeNull();
      expect(attributionLine(r, "BUG-x")).toBe("**Reported by:** `u77` (GitHub ID `77`) · report `BUG-x`");
      expect(reportMarker(r, "BUG-x", "bug")).toBe("<!-- shrincs-report: v1 report=BUG-x reporter_id=77 login=u77 kind=bug -->");
      expect(plusOneMarker(r, "BUG-x")).toBe("<!-- shrincs-report-plus-one: v1 report=BUG-x reporter_id=77 login=u77 -->");
    }
    expect(reporterOf(77, "a".repeat(39)).login).toBe("a".repeat(39));
    expect(reporterOf(77, "A1-b").login).toBe("A1-b");
  });

  it("puts the attribution first and the marker last on a filed bug", async () => {
    const { env, token, filer } = await setup();
    const j = (await (await env.req("POST", "/api/v1/reports/bug", { token, body: BUG })).json()) as Record<string, unknown>;
    expect(j).toMatchObject({ filed: true });
    const report = String(j.report);
    expect(report).toMatch(/^BUG-/);
    const body = lines(filer.issues[0]?.body);
    expect(body[0]).toBe(`**Reported by:** [\`reporter1\`](https://github.com/reporter1) (GitHub ID \`501\`) · report \`${report}\``);
    expect(body.at(-1)).toBe(`<!-- shrincs-report: v1 report=${report} reporter_id=501 login=reporter1 kind=bug -->`);
    expect(String(filer.issues[0]?.body)).not.toContain("@reporter1");
  });

  it("attributes a filed feature with kind=feature", async () => {
    const { env, token, filer } = await setup();
    const j = (await (await env.req("POST", "/api/v1/reports/bug", { token, body: FEATURE })).json()) as Record<string, unknown>;
    expect(j).toMatchObject({ filed: true });
    const body = lines(filer.issues[0]?.body);
    expect(body[0]).toContain("[`reporter1`](https://github.com/reporter1) (GitHub ID `501`)");
    expect(body.at(-1)).toBe(`<!-- shrincs-report: v1 report=${String(j.report)} reporter_id=501 login=reporter1 kind=feature -->`);
  });

  it("uses `u<id>` when the stored login is not a valid GitHub login or the person has no row", async () => {
    const { env, filer } = await setup();
    env.ctx.db.exec("UPDATE people SET login = 'evil](https://x) -->' WHERE id = 501");
    const j = await fileBug(env.ctx, 501, BUG, "req_a", filer);
    expect(lines(filer.issues[0]?.body)[0]).toBe(`**Reported by:** \`u501\` (GitHub ID \`501\`) · report \`${String(j.report)}\``);
    expect(lines(filer.issues[0]?.body).at(-1)).toBe(`<!-- shrincs-report: v1 report=${String(j.report)} reporter_id=501 login=u501 kind=bug -->`);
    const k = await fileBug(env.ctx, 777, { ...BUG, title: "another unrelated failure entirely" }, "req_b", filer);
    expect(lines(filer.issues[1]?.body)[0]).toBe(`**Reported by:** \`u777\` (GitHub ID \`777\`) · report \`${String(k.report)}\``);
    expect(String(filer.issues[1]?.body)).not.toContain("github.com/u777");
  });

  it("puts the reporter ID and a +1 marker on the duplicate comment", async () => {
    const { env, token, filer } = await setup();
    await env.req("POST", "/api/v1/reports/bug", { token, body: BUG });
    const token2 = await env.signIn(509, "reporter9");
    const dup = (await (await env.req("POST", "/api/v1/reports/bug", { token: token2, body: BUG })).json()) as Record<string, unknown>;
    expect(dup).toMatchObject({ filed: false, duplicate_of: filer.issues[0]?.url });
    const comment = String(filer.comments[0]?.body);
    expect(lines(comment)[0]).toBe("+1 from `reporter9` (GitHub ID `509`) (major, always).");
    expect(lines(comment).at(-1)).toBe(`<!-- shrincs-report-plus-one: v1 report=${String(dup.report)} reporter_id=509 login=reporter9 -->`);
    expect(comment).not.toContain("shrincs-report: v1");
  });

  it("plusOneBody falls back to `u<id>` for an invalid login", () => {
    const body = plusOneBody(reporterOf(42, "not valid"), "BUG-z", validateBug(BUG));
    expect(lines(body)[0]).toBe("+1 from `u42` (GitHub ID `42`) (major, always).");
    expect(lines(body).at(-1)).toBe("<!-- shrincs-report-plus-one: v1 report=BUG-z reporter_id=42 login=u42 -->");
  });

  it("leaves the unauthenticated preview without attribution or marker", async () => {
    const { env } = await setup();
    for (const args of [BUG, FEATURE]) {
      const r = await env.req("POST", "/api/v1/mcp", { key: null, headers: { accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-06-18" }, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_bug", arguments: args } } });
      const data = JSON.parse(((await r.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text) as Record<string, unknown>;
      expect(data).toMatchObject({ status: "preview", filed: false });
      expect(String(data.body)).not.toContain("Reported by");
      expect(String(data.body)).not.toContain("shrincs-report");
      expect(lines(data.body)[0]).toMatch(/^\*\*Component:\*\*/);
    }
  });

  it("still redacts and neutralizes user fields in an attributed body and +1", async () => {
    const { env, token, filer } = await setup();
    const hostile = { ...REPORT_WITH_COOKIE, steps: "Ping @murchandamus and bitcoin/bips#2407 at https://github.com/bitcoin/bips/pull/2407" };
    expect(await (await env.req("POST", "/api/v1/reports/bug", { token, body: hostile })).json()).toMatchObject({ filed: true });
    expect(await (await env.req("POST", "/api/v1/reports/bug", { token, body: hostile })).json()).toMatchObject({ duplicate_of: filer.issues[0]?.url });
    const body = String(filer.issues[0]?.body);
    expect(lines(body)[0]).toMatch(/^\*\*Reported by:\*\* \[`reporter1`\]/);
    expectRedactedCookie(body);
    expect(body).toContain("@​murchandamus");
    expect(body).toContain("bitcoin/bips#​2407");
    expect(body).toContain("`https://github.com/bitcoin/bips/pull/2407`");
    expectRedactedCookie(filer.comments[0]?.body);
  });

  it("labels trusted-reporter issues and waives per-person daily report and +1 limits while keeping per-issue dedupe", async () => {
    const { env, filer } = await setup();
    const today = env.ctx.now().toISOString().slice(0, 10);
    const tomorrow = new Date(env.ctx.now().getTime() + 86_400_000).toISOString().slice(0, 10);
    env.ctx.governance = {
      ...env.ctx.governance,
      trusted_reporters: [
        { id: 289396684, login: "MrHodlX", reason: "trusted", granted_by: "Rob1Ham", granted_at: today, expires: tomorrow },
      ],
    };
    const trustedTok = await env.signIn(289396684, "MrHodlX");

    // Bug and feature reports carry the `trusted-reporter` label.
    const bugRes = await env.req("POST", "/api/v1/reports/bug", { token: trustedTok, body: BUG });
    expect(bugRes.status).toBe(200);
    expect(filer.issues[0]?.labels).toEqual(["kind:platform", "bug", "reported-via-api", "component:leases", "trusted-reporter"]);

    const featRes = await env.req("POST", "/api/v1/reports/bug", { token: trustedTok, body: FEATURE });
    expect(featRes.status).toBe(200);
    expect(filer.issues[1]?.labels).toEqual(["kind:platform", "enhancement", "component:api", "trusted-reporter"]);

    // Exceeding BUG_LIMITS.perPersonPerDay (25) still succeeds for an active trusted reporter.
    for (let i = 0; i < BUG_LIMITS.perPersonPerDay; i++) {
      const r = await env.req("POST", "/api/v1/reports/bug", {
        token: trustedTok,
        body: { ...BUG, title: `Incident case${i} topic${i} failure${i} detail${i}` },
      });
      expect(r.status, `report ${i}`).toBe(200);
      expect(await r.json()).toMatchObject({ filed: true });
    }
    expect(filer.issues.length).toBe(BUG_LIMITS.perPersonPerDay + 2);

    // Per-person +1 limit is waived across distinct open issues, while duplicate +1 on the same issue today is still skipped.
    env.clock.advance(61_000);
    const otherTok = await env.signIn(511, "reporter11");
    for (let i = 0; i < BUG_LIMITS.plusOnePerPersonPerDay + 1; i++) {
      if (i > 0 && i % 20 === 0) env.clock.advance(61_000);
      const t = `Shared outage beta${i} route${i} timeout${i} shard${i}`;
      filer.issues.push({ number: 1000 + i, url: `https://github.com/shrincsnet/shrincs.review/issues/${1000 + i}`, title: `bug: api: ${t}`, body: "", labels: ["bug", "reported-via-api", "component:api"] });
      const dup = await env.req("POST", "/api/v1/reports/bug", { token: trustedTok, body: { ...BUG, component: "api", title: t } });
      expect(dup.status).toBe(200);
      expect(await dup.json()).toMatchObject({ filed: false, comment_skipped: null });
    }
    // Second +1 on the exact same issue on the same day is still skipped with the trusted-reporter message.
    const sameAgain = await env.req("POST", "/api/v1/reports/bug", {
      token: trustedTok,
      body: { ...BUG, component: "api", title: "Shared outage beta0 route0 timeout0 shard0" },
    });
    expect(sameAgain.status).toBe(200);
    expect(await sameAgain.json()).toMatchObject({ filed: false, comment_url: null, comment_skipped: "rate-limited: one +1 per issue per day" });

    // Non-trusted reporter does not get the trusted-reporter label.
    const normalRes = await env.req("POST", "/api/v1/reports/bug", {
      token: otherTok,
      body: { ...BUG, title: "Regular reporter issue without trusted label" },
    });
    expect(normalRes.status).toBe(200);
    expect(filer.issues.at(-1)?.labels).toEqual(["kind:platform", "bug", "reported-via-api", "component:leases"]);
  });
});
