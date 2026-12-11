// hygiene main with a fake GitHub (incl. a real tar.gz of the PR head) and a fake Task API verifying HMAC.
import { mkdtempSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { verifyInternal } from "../../../checker/src/internal-hmac.ts";
import { StaticTokenSource } from "../lib/broker-client.ts";
import { FakeInvoker, StaticSecrets, fakeFetch, jsonResponse, type FakeRequest } from "../lib/fakes.ts";
import { extractTarGz, safeRelative, TarLimitError } from "../lib/tar.ts";
import { configFromEnv, makeHygieneHandler, REQUIRED_ENV } from "../hygiene/main.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import type { HygieneResult } from "../hygiene/handler.ts";

const ROOT = new URL("../../..", import.meta.url).pathname;
const REPO = "shrincsnet/shrincs.review";
const GH = "https://api.github.test";
const API = "https://staging.shrincs.test";
const HMAC = "hmac-test";
const MAIN = "f".repeat(40);
const HEAD = "b".repeat(40);
const GROUP = "e".repeat(40); // a merge-group commit
const QUEUE = `gh-readonly-queue/main/pr-5-${MAIN}`;

// ---- tiny ustar writer for tests
function header(name: string, size: number, type = "0"): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100, "ascii");
  h.write("0000000\0", 108, "ascii");
  h.write("0000000\0", 116, "ascii");
  h.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  h.write("00000000000\0", 136, "ascii");
  h.write("        ", 148, "ascii");
  h.write(type, 156, "ascii");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return h;
}
function entry(name: string, data: Buffer | string, type = "0"): Buffer {
  const d = Buffer.from(data);
  return Buffer.concat([header(name, d.length, type), d, Buffer.alloc((512 - (d.length % 512)) % 512)]);
}
function pax(path: string): Buffer {
  const rec = (n: number) => `${n} path=${path}\n`;
  let len = rec(0).length;
  while (rec(len).length !== len) len = rec(len).length;
  return entry("pax", rec(len), "x");
}
function tgz(...entries: Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

describe("tar extractor", () => {
  it("extracts regular files under the stripped top directory, honours pax paths and skips links and traversal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tar-"));
    const long = `top/${"d".repeat(120)}/long.md`;
    const r = await extractTarGz(
      [tgz(entry("pax_global_header", "52 comment=abc\n", "g"), entry("top/", "", "5"), entry("top/a/b.md", "hello"), pax(long), entry("ignored-name", "LONG"), entry("top/link", "", "2"), entry("top/../escape.md", "x"))],
      dir,
    );
    expect(r.files).toBe(2);
    expect(r.special).toEqual(["link"]);
    expect(readFileSync(join(dir, "a/b.md"), "utf8")).toBe("hello");
    expect(readFileSync(join(dir, "d".repeat(120), "long.md"), "utf8")).toBe("LONG");
    expect(existsSync(join(dir, "link"))).toBe(false);
    expect(readdirSync(join(dir, ".."))).not.toContain("escape.md");
    expect(safeRelative("top/../x")).toBeUndefined();
  });

  it("enforces size limits (tar-bomb)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tar-"));
    const big = tgz(entry("top/big.bin", Buffer.alloc(300_000)));
    await expect(extractTarGz([big], dir, { maxCompressedBytes: 1e9, maxTotalBytes: 100_000, maxEntries: 10, maxFileBytes: 1e9 })).rejects.toBeInstanceOf(TarLimitError);
    const r = await extractTarGz([big], dir, { maxCompressedBytes: 1e9, maxTotalBytes: 1e9, maxEntries: 10, maxFileBytes: 1000 });
    expect(r.skipped).toEqual(["big.bin"]);
  });
});

// ---- hygiene end to end with fakes
const FORM = "## Record\n\n```\ntask: TASK-000001\nlease: 7\nfinding: FND-000005\nreview: none\nsubject: none\n```\n\n- [x] No writes outside the `shrincsnet` organisation: neither I nor my agent created anything outside it.\n";
const MSG = "FND-000005 docs: claim\n\nbody\n\nAgent: claude-code/claude-opus-5-5\nTask: TASK-000001\nSigned-off-by: A <a@users.noreply.github.com>\n";
const FIXTURE = join(ROOT, "tests/fixtures/content");

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)]));
}

interface HeadOpts {
  /** The PR's files listing (default: the one finding file). */
  files?: Record<string, unknown>[];
  /** Extra tarball entries, named relative to the repository root. */
  extra?: { name: string; data: string; type: string }[];
  changedFiles?: number;
  /** SHAs that are tips of `gh-readonly-queue/` branches (default: none). */
  queueTips?: string[];
}

function github(opts: HeadOpts = {}) {
  const checks: Record<string, unknown>[] = [];
  const labels: { add?: string[]; remove?: string }[] = [];
  const closed: number[] = [];
  // Check state of the merge-group commit: what the two list endpoints answer, and every PATCH of a check run.
  const group: { suites: Record<string, unknown>[]; runs: Record<string, unknown>[]; patches: { id: number; body: Record<string, unknown> }[] } = { suites: [], runs: [], patches: [] };
  // The PR head tree: the checker's fixture content repo (valid on its own), which already holds FND-000005.
  const top = `shrincsnet-shrincs.review-${HEAD.slice(0, 7)}`;
  const tar = tgz(...walk(FIXTURE).map((abs) => entry(`${top}/${relative(FIXTURE, abs)}`, readFileSync(abs))), ...(opts.extra ?? []).map((e) => entry(`${top}/${e.name}`, e.data, e.type)));
  const files = opts.files ?? [{ filename: "findings/FND-000005/finding.md", status: "added", additions: 7, deletions: 0, changes: 7 }];
  const dirFiles = (dir: string) => readdirSync(join(ROOT, dir)).filter((f) => f.endsWith(".yaml")).map((name) => ({ name, path: `${dir}/${name}`, type: "file", size: 1 }));
  const route = (r: FakeRequest): Response | undefined => {
    if (r.url.origin === "https://codeload.github.test") return new Response(new Uint8Array(tar));
    if (r.url.origin !== GH) return undefined;
    const p = r.url.pathname.replace(`/repos/${REPO}`, "");
    if (r.headers.authorization !== "Bearer ghs_hygiene") return jsonResponse({ message: "Bad credentials" }, 401);
    if (p === "/git/ref/heads/main") return jsonResponse({ object: { sha: MAIN } });
    const dir = /^\/contents\/(policy|governance)$/.exec(p);
    if (dir && r.url.searchParams.get("ref") === MAIN) return jsonResponse(dirFiles(dir[1]!));
    const file = /^\/contents\/((?:policy|governance)\/[a-z0-9-]+\.yaml)$/.exec(p);
    if (file) return new Response(readFileSync(join(ROOT, file[1]!), "utf8"), { headers: { "content-type": "application/vnd.github.raw+json; charset=utf-8" } });
    if (p === "/pulls/5" && r.method === "GET") {
      return jsonResponse({ number: 5, node_id: "PR_5", state: "open", title: "FND-000005 docs: explainer wording about tree height", body: FORM, user: { id: 42, login: "alice" }, changed_files: opts.changedFiles ?? files.length, head: { sha: HEAD, ref: "t/TASK-000001/7/FND-000005", repo: { full_name: "alice/shrincs.review" } }, base: { sha: MAIN, ref: "main" }, labels: [{ name: "triage:needs-info" }, { name: "hygiene:lease-unverified" }] });
    }
    if (p === "/pulls/5/commits") return jsonResponse([{ sha: "c".repeat(40), commit: { message: MSG } }]);
    if (p === "/pulls/5/files") return jsonResponse(files);
    if (p === "/pulls/5/reviews") return jsonResponse([]);
    if (p === `/tarball/${HEAD}`) return new Response(null, { status: 302, headers: { location: "https://codeload.github.test/t.tar.gz" } });
    if (p === "/git/matching-refs/heads/gh-readonly-queue/") return jsonResponse((opts.queueTips ?? []).map((sha, i) => ({ ref: `refs/heads/gh-readonly-queue/main/pr-${i + 1}-${MAIN}`, object: { sha } })));
    if (p === `/compare/${MAIN}...${GROUP}`) return jsonResponse({ status: "ahead", ahead_by: 1, behind_by: 0, commits: [{ sha: GROUP, commit: { message: "FND-000005 docs: explainer wording (#5)\n\nbody" } }] });
    if (p === `/commits/${GROUP}/check-suites`) return jsonResponse({ total_count: group.suites.length, check_suites: group.suites });
    if (p === `/commits/${GROUP}/check-runs` && r.url.searchParams.get("filter") === "all") {
      const runs = group.runs.filter((c) => c.name === r.url.searchParams.get("check_name"));
      return jsonResponse({ total_count: runs.length, check_runs: runs });
    }
    if (p === "/check-runs" && r.method === "POST") {
      const body = JSON.parse(r.body);
      checks.push(body);
      if (body.head_sha === GROUP) group.runs.push({ id: 1, name: body.name, head_sha: GROUP, status: body.status, conclusion: body.conclusion ?? null, external_id: body.external_id ?? "", app: { id: 6153614, slug: "shrincs-review-bot" }, check_suite: { id: 900 } });
      return jsonResponse({ id: 1 }, 201);
    }
    if (p === "/check-runs/1" && r.method === "PATCH") {
      const body = JSON.parse(r.body);
      group.patches.push({ id: 1, body });
      Object.assign(group.runs.find((c) => c.id === 1) ?? {}, { status: body.status, conclusion: body.conclusion });
      return jsonResponse({ id: 1 });
    }
    if (p === "/issues/5/labels" && r.method === "POST") {
      labels.push({ add: JSON.parse(r.body).labels });
      return jsonResponse([]);
    }
    if (p.startsWith("/issues/5/labels/") && r.method === "DELETE") {
      labels.push({ remove: decodeURIComponent(p.split("/").pop()!) });
      return jsonResponse([]);
    }
    if (p === "/pulls/5" && r.method === "PATCH") {
      closed.push(5);
      return jsonResponse({});
    }
    if (r.url.pathname === "/search/issues") return jsonResponse({ total_count: 1 });
    return undefined;
  };
  return { route, checks, labels, closed, group };
}

function taskApi(leaseValid = true) {
  const events: { delivery: string; body: Record<string, unknown> }[] = [];
  const route = (r: FakeRequest): Response | undefined => {
    if (r.url.origin !== API) return undefined;
    if (r.url.pathname === "/api/v1/snapshot") return jsonResponse({ people: [{ id: 42, login: "alice", tier: "T1" }] });
    const v = verifyInternal(HMAC, { timestamp: r.headers["x-shrincs-timestamp"], delivery: r.headers["x-shrincs-delivery"], signature: r.headers["x-shrincs-signature-256"] }, r.method === "GET" ? "" : r.body, new Date());
    if (!v.ok) return jsonResponse({ error: "unauthenticated", reason: v.reason }, 401);
    if (r.url.pathname === "/internal/leases/verify") return jsonResponse(leaseValid ? { lease: "7", valid: true, reason: "ok", in_grace: false, kind: "area-review", reserved_ids: ["FND-000005"] } : { lease: "7", valid: false, reason: "lease-expired", kind: "area-review" });
    if (r.url.pathname === "/internal/events") {
      events.push({ delivery: v.delivery, body: JSON.parse(r.body) });
      return jsonResponse({ delivery: v.delivery, result: {} });
    }
    return undefined;
  };
  return { route, events };
}

const env = { CONTENT_REPO: REPO, TASK_API_BASE: API, INTERNAL_HMAC_SECRET_ARN: "arn:hmac", BROKER_FUNCTION_NAME: "shrincs-review-broker-hygiene", AWS_REGION: "us-east-1", GITHUB_API_BASE: GH };
const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

const prEvent = (kind = "pull_request.opened"): NormalizedEvent => ({
  kind, delivery: "4f6c1d7e-0000-1111-2222-333344445555", repo: REPO, sender: { id: 42, login: "alice" },
  pr: { number: 5, head_sha: HEAD, base_ref: "main", head_ref: "t/TASK-000001/7/FND-000005", head_repo: "alice/shrincs.review", title: "x", author_id: 42, author_login: "alice", state: "open", merged: false, merge_commit_sha: null },
});

function setup(leaseValid = true, opts: HeadOpts = {}) {
  const gh = github(opts);
  const api = taskApi(leaseValid);
  const f = fakeFetch(gh.route, api.route);
  const scratchDir = mkdtempSync(join(tmpdir(), "hyg-"));
  const broker = new FakeInvoker({ "shrincs-review-broker-hygiene": () => ({ token: "ghs_hygiene", expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { contents: "read" } }) });
  const h = makeHygieneHandler(configFromEnv(env), { secrets: new StaticSecrets({ "arn:hmac": HMAC }), invoker: broker, fetch: f, sleep: async () => {}, scratchDir, logger: quiet });
  return { h, gh, api, f, scratchDir, broker };
}

describe("hygiene main", () => {
  it("exports REQUIRED_ENV", () => {
    expect(REQUIRED_ENV).toEqual(["CONTENT_REPO", "TASK_API_BASE", "INTERNAL_HMAC_SECRET_ARN", "BROKER_FUNCTION_NAME", "AWS_REGION"]);
    expect(() => configFromEnv({ ...env, BROKER_FUNCTION_NAME: "" })).toThrow(/BROKER_FUNCTION_NAME/);
  });

  it("evaluates a leased finding PR end to end: trusted policy from main, head tarball, check run, labels, signed intake", async () => {
    const s = setup();
    const r = await s.h(prEvent());
    expect(r).toEqual({ evaluated: [5], closed: [], intake: ["FND-000005"] });
    expect(s.broker.calls[0]).toMatchObject({ name: "shrincs-review-broker-hygiene", payload: { action: "token" } });
    expect(s.gh.checks).toEqual([expect.objectContaining({ name: "shrincs-gate", head_sha: HEAD, status: "completed", conclusion: "success" })]);
    // Differential labels: the stale hygiene label goes; triage:* is never touched.
    expect(s.gh.labels).toEqual([{ remove: "hygiene:lease-unverified" }]);
    expect(s.api.events).toHaveLength(1);
    expect(s.api.events[0]!.delivery).toBe("4f6c1d7e-0000-1111-2222-333344445555-hyg");
    expect(s.api.events[0]!.body).toMatchObject({ type: "pr.opened", pr: 5, submission_gate: "passed", finding: { id: "FND-000005" } });
    // No PR comments, and the token never left the API origin.
    expect(s.f.requests.some((q) => q.url.pathname.endsWith("/comments"))).toBe(false);
    expect(s.f.requests.filter((q) => q.url.origin !== GH).every((q) => q.headers.authorization === undefined)).toBe(true);
    // Scratch trees are cleaned up.
    await new Promise((res) => setTimeout(res, 20));
    expect(readdirSync(s.scratchDir).filter((d) => d.startsWith("tree-"))).toEqual([]);
  });

  it("checks a rename's old path, refuses symlinks and unreadable paths, and fails a cut-short file list", async () => {
    const f = (filename: string, status = "added", previous_filename?: string) => ({ filename, status, additions: 1, deletions: 0, changes: 1, previous_filename });
    const s = setup(true, {
      files: [
        f("findings/FND-000005/finding.md"),
        // Moved out of a platform path into an allowed record path: only the new path used to be checked.
        f("findings/FND-000005/evidence/app.md", "renamed", "api/src/app.ts"),
        f("findings/FND-000005/evidence/link.md"),
        f("findings/FND-000005/evidence/sub"),
      ],
      extra: [
        { name: "findings/FND-000005/evidence/app.md", data: "moved\n", type: "0" },
        { name: "findings/FND-000005/evidence/link.md", data: "", type: "2" }, // symlink
      ],
    });
    await s.h(prEvent());
    const summary = (s.gh.checks[0] as { conclusion: string; output: { summary: string } });
    expect(summary.conclusion).toBe("failure");
    expect(summary.output.summary).toContain("platform-approval-required");
    expect(summary.output.summary).toContain('- paths.not-allowed "api/src/app.ts"');
    expect(summary.output.summary).toContain('- paths.special "findings/FND-000005/evidence/link.md"');
    expect(summary.output.summary).toContain('- paths.unreadable "findings/FND-000005/evidence/sub"');
    expect(s.api.events.map((e) => [e.body.checks, e.body.submission_gate])).toEqual([["failing", undefined]]); // no intake

    const cut = setup(true, { changedFiles: 3001 });
    await cut.h(prEvent());
    const c = cut.gh.checks[0] as { conclusion: string; output: { summary: string } };
    expect(c.conclusion).toBe("failure");
    expect(c.output.summary).toContain('- paths.incomplete "files"');
    expect(c.output.summary).toContain("platform-approval-required");
  });

  // ADR 0036: on a merge group the gate is opened in_progress and completed only from the real ci-merge-group job.
  it("merge group end to end: opens shrincs-gate in_progress, then one PATCH after ci-merge-group succeeded", async () => {
    const s = setup();
    const base = { delivery: "5a7d2e8f-0000-1111-2222-333344445555", repo: REPO, sender: { id: null, login: null } };
    const requested: NormalizedEvent = { ...base, kind: "merge_group.checks_requested", merge_group: { head_sha: GROUP, head_ref: `refs/heads/${QUEUE}`, base_sha: MAIN, base_ref: "refs/heads/main" } };
    expect(await s.h(requested)).toEqual({ evaluated: [5], closed: [], intake: [], merge_group: "pending" });
    expect(s.gh.checks).toHaveLength(1);
    expect(s.gh.checks[0]).toMatchObject({ name: "shrincs-gate", head_sha: GROUP, status: "in_progress", external_id: `merge-group:${QUEUE}` });
    expect(s.gh.checks[0]).not.toHaveProperty("conclusion");
    expect(s.gh.group.patches).toEqual([]);
    // A merge group never labels or closes a PR and records no intake.
    expect([s.gh.labels, s.gh.closed, s.api.events]).toEqual([[], [], []]);

    // The job finishes: the queue-branch suite holds the real run; the push to main adds a skipped twin later.
    const actions = { id: 15368, slug: "github-actions" };
    s.gh.group.suites.push({ id: 1, head_branch: QUEUE, status: "completed", conclusion: "success", app: actions }, { id: 2, head_branch: "main", status: "completed", conclusion: "success", app: actions });
    s.gh.group.runs.push(
      { id: 20, name: "ci-merge-group", head_sha: GROUP, status: "completed", conclusion: "skipped", external_id: "x", app: actions, check_suite: { id: 2 } },
      { id: 10, name: "ci-merge-group", head_sha: GROUP, status: "completed", conclusion: "success", external_id: "y", app: actions, check_suite: { id: 1 } },
    );
    const done: NormalizedEvent = { ...base, kind: "check_run.completed", check: { head_sha: GROUP, status: "completed", conclusion: "success", app_slug: "github-actions", name: "ci-merge-group", pull_requests: [] } };
    expect(await s.h(done)).toEqual({ evaluated: [], closed: [], intake: [], merge_group: "success" });
    expect(s.gh.group.patches).toEqual([{ id: 1, body: expect.objectContaining({ status: "completed", conclusion: "success" }) }]);
    expect(s.gh.checks).toHaveLength(1); // no second run
    // A second nudge (workflow_run.completed) finds no open gate and changes nothing.
    const again: NormalizedEvent = { ...base, kind: "workflow_run.completed", workflow_run: { id: 7, path: ".github/workflows/ci.yml", head_branch: QUEUE, head_sha: GROUP, event: "merge_group", status: "completed", conclusion: "success" } };
    expect(await s.h(again)).toEqual({ evaluated: [], closed: [], intake: [] });
    expect(s.gh.group.patches).toHaveLength(1);
    expect(s.f.requests.some((q) => q.url.pathname.endsWith("/comments"))).toBe(false);
  });

  it("a PR whose head is a merge-queue tip gets no check run", async () => {
    const s = setup(false, { queueTips: ["a".repeat(40), HEAD] }); // the invalid lease would otherwise close it
    expect(await s.h(prEvent())).toEqual({ evaluated: [], closed: [], intake: [], skipped: "merge-queue-commit" });
    expect(s.gh.checks).toEqual([]);
    expect(s.gh.labels).toEqual([]);
    expect(s.gh.closed).toEqual([]);
    expect(s.api.events).toEqual([]);
    expect(s.f.requests.some((q) => q.url.pathname.includes("/tarball/"))).toBe(false);
  });

  it("closes with no-lease (PATCH state=closed, no comment) when the lease is invalid", async () => {
    const s = setup(false);
    const r = await s.h(prEvent());
    expect((r as HygieneResult).closed).toEqual([5]);
    expect(s.gh.closed).toEqual([5]);
    expect(s.api.events).toEqual([]);
  });

  it("ignores events for other repositories and acknowledges SQS batches", async () => {
    const s = setup();
    expect(await s.h({ ...prEvent(), repo: "other/repo" })).toEqual({ evaluated: [], closed: [], intake: [] });
    expect(await s.h({ Records: [{ messageId: "m", body: "{}" }] })).toEqual({ batchItemFailures: [] });
    expect(s.f.requests).toEqual([]);
  });

  it("uses a static token source when given (no broker)", async () => {
    const gh = github();
    const api = taskApi();
    const h = makeHygieneHandler(configFromEnv(env), { secrets: new StaticSecrets({ "arn:hmac": HMAC }), invoker: new FakeInvoker(), tokens: new StaticTokenSource("ghs_hygiene"), fetch: fakeFetch(gh.route, api.route), sleep: async () => {}, scratchDir: mkdtempSync(join(tmpdir(), "hyg-")), logger: quiet });
    expect(((await h(prEvent("pull_request.synchronize"))) as HygieneResult).evaluated).toEqual([5]);
    expect(api.events[0]!.body.type).toBe("pr.synchronized");
  });

  // Staging, session 3: `GET .../git/ref/heads/main -> 404` before main exists made every event a FunctionError
  // (plus two async retries). Now: one structured warn line and a clean, neutral result; nothing is touched.
  for (const status of [404, 409]) {
    it(`finishes cleanly with hygiene.base-missing when main does not exist yet (${status})`, async () => {
      const gh = github();
      const api = taskApi();
      const lines: { level: string; msg: string; data?: Record<string, unknown> }[] = [];
      const logger = { ...quiet, warn: (msg: string, data?: Record<string, unknown>) => void lines.push({ level: "warn", msg, data }), error: (msg: string, data?: Record<string, unknown>) => void lines.push({ level: "error", msg, data }) };
      const missing = (r: FakeRequest) => (r.url.pathname === `/repos/${REPO}/git/ref/heads/main` ? jsonResponse({ message: status === 404 ? "Not Found" : "Git Repository is empty." }, status) : undefined);
      const f = fakeFetch(missing, gh.route, api.route);
      const h = makeHygieneHandler(configFromEnv(env), { secrets: new StaticSecrets({ "arn:hmac": HMAC }), invoker: new FakeInvoker(), tokens: new StaticTokenSource("ghs_hygiene"), fetch: f, sleep: async () => {}, scratchDir: mkdtempSync(join(tmpdir(), "hyg-")), logger: logger as never });
      expect(await h(prEvent())).toEqual({ evaluated: [], closed: [], intake: [], skipped: "base-missing" });
      expect(lines).toEqual([{ level: "warn", msg: "hygiene.base-missing", data: expect.objectContaining({ branch: "main", status, pr: 5 }) }]);
      expect(gh.checks).toEqual([]);
      expect(gh.labels).toEqual([]);
      expect(gh.closed).toEqual([]);
      expect(api.events).toEqual([]);
      expect(f.requests).toHaveLength(1); // only the ref lookup; it is not retried
    });
  }
});
