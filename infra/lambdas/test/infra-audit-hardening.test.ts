import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { loadPolicy } from "../../../checker/src/policy.ts";
import { makeHygieneHandler } from "../hygiene/main.ts";
import { evaluateSpamGuard } from "../hygiene/spam-guard.ts";
import { evaluateGate, type GateInput } from "../hygiene/gate.ts";
import { queuedHead } from "../hygiene/queue-head.ts";
import { Dispatcher } from "../dispatcher/handler.ts";
import type { DispatcherDeps } from "../dispatcher/ports.ts";
import { makeReaperHandler } from "../reaper/main.ts";
import { extractPdfText } from "../auto-reviewer/pdf.ts";
import { parseMessage } from "../mail-forwarder/mime.ts";
import { makeForwarder } from "../mail-forwarder/handler.ts";
import { sanitizeCheckEnv } from "../../train/src/checks.ts";
import type { GhPullFile, GitHubClient } from "../lib/github.ts";
import type { Compute, FunctionInvoker, HeadableObjectStore, Queue, ScannableTable } from "../lib/ports.ts";
import { makeLogger } from "../lib/env.ts";
import { FakeJobsTable } from "./dispatcher-fakes.ts";

describe("infra audit hardening regressions", () => {
  it("hygiene TRAIN_VERDICT_ONLY=true rejects non-verdict NormalizedEvents", async () => {
    const invoker: FunctionInvoker = {
      invoke: async <T = unknown>() => ({} as T),
      invokeAsync: async () => {},
    };
    const h = makeHygieneHandler(
      {
        CONTENT_REPO: "shrincsnet/shrincs.review",
        TASK_API_BASE: "https://shrincs.review",
        INTERNAL_HMAC_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:097610387654:secret:test",
        BROKER_FUNCTION_NAME: "broker-train-verdict",
        AWS_REGION: "us-east-1",
        TRAIN_VERDICT_ONLY: "true",
      },
      {
        secrets: { getString: async () => "k" },
        invoker,
      },
    );
    await expect(
      h({
        kind: "issue_comment.created",
        delivery: "d-1",
        repo: "shrincsnet/shrincs.review",
        sender: { id: 1, login: "attacker" },
      } as never),
    ).rejects.toThrow("train-verdict-only mode rejects non-verdict events");
  });

  it("spam-guard fails closed when >200 allowlisted URLs precede an external URL", () => {
    const body = `${Array.from({ length: 205 }, (_, i) => `https://shrincs.review/p${i}`).join(" ")} https://evil.example/phish`;
    const res = evaluateSpamGuard({
      surface: "issue_comment",
      body,
      authorLogin: "burner",
      authorAssociation: "NONE",
      isOwnThread: false,
    });
    expect(res.action).toBe("delete-untrusted-non-text");
    expect(res.reasons).toContain("external-url");
  });

  it("hygiene gate blocks non-maintainer clearing numeric points_basis and suppresses intake on author-unverified", () => {
    const policy = loadPolicy(".");
    const baseTask = `---\nid: TASK-000001\nkind: area-review\ntitle: Test task\npoints_basis: 3\nscope_author_maintainer: false\n---\nbody\n`;
    const headTask = `---\nid: TASK-000001\nkind: area-review\ntitle: Test task\npoints_basis: by-outcome\nscope_author_maintainer: false\n---\nbody\n`;

    const taskDecision = evaluateGate(
      {
        event: "pull_request",
        pr: { number: 1, head_sha: "a".repeat(40), branch: "p/edit-task", title: "edit task", body: "", author_id: 42, author_login: "contrib", draft: false },
        commits: [{ sha: "a".repeat(40), message: "edit\n\nSigned-off-by: c <c@e>" }],
        files: [{ path: "tasks/TASK-000001.md", status: "modified", additions: 1, deletions: 1 }],
        contents: { "tasks/TASK-000001.md": headTask },
        baseContents: { "tasks/TASK-000001.md": baseTask },
        form: { raw: {}, missing: [] },
        author: { tier: "T2", open_prs: 0, maintainer: false, unverified: false },
        lease: { status: "not-needed" },
        approvals: [],
        treeIssues: [],
      } as unknown as GateInput,
      policy,
    );
    expect(taskDecision.issues.some((i) => i.rule === "gate.maintainer-task-fields")).toBe(true);

    const fndDecision = evaluateGate(
      {
        event: "pull_request",
        pr: { number: 2, head_sha: "b".repeat(40), branch: "t/LSE-000001/FND-000001", title: "finding", body: "", author_id: 42, author_login: "contrib", draft: false },
        commits: [{ sha: "b".repeat(40), message: "add finding\n\nSigned-off-by: c <c@e>" }],
        files: [{ path: "findings/FND-000001/finding.md", status: "added", additions: 10, deletions: 0 }],
        contents: { "findings/FND-000001/finding.md": "---\nid: FND-000001\n---\nbody\n" },
        form: { raw: {}, missing: [] },
        author: { tier: "T1", open_prs: 0, maintainer: false, unverified: true },
        lease: { status: "active", owns_finding_id: true, id: "LSE-000001", kind: "area-review" },
        approvals: [],
        treeIssues: [],
      } as unknown as GateInput,
      policy,
    );
    expect(fndDecision.reasons).toContain("author-unverified");
    expect(fndDecision.intake).toBeNull();
  });

  it("queuedHead detects stale destination blob on renamed files already listed in the merge group", async () => {
    const GROUP = "a".repeat(40);
    const PARENT = "b".repeat(40);
    const OLD = "1".repeat(40);
    const NEW = "2".repeat(40);
    const f = (filename: string, status: string, sha: string, previous_filename?: string): GhPullFile => ({
      filename,
      status,
      sha,
      additions: 1,
      deletions: 0,
      changes: 1,
      ...(previous_filename ? { previous_filename } : {}),
    });
    const gh = {
      repo: "example/repo",
      getCommitParents: async () => [PARENT],
      compareCommits: async () => ({
        status: "ahead",
        ahead_by: 1,
        behind_by: 0,
        commits: [],
        files: [f("docs/old.md", "removed", OLD), f("docs/new.md", "added", OLD)],
      }),
      request: async () => ({ status: 404, data: null }),
    } as unknown as GitHubClient;
    expect(await queuedHead(gh, GROUP, [f("docs/new.md", "renamed", NEW, "docs/old.md")])).toBe("changed");
  });

  it("dispatcher rejects checker-dispatch when parent BuildVM job is missing or failed", async () => {
    const jobs = new FakeJobsTable();
    const SHA = "c".repeat(40);
    const deps = {
      config: {
        mode: "live",
        stagingBucket: "s",
        runnerRoleId: "AROAROLE",
        launchTemplates: { "lean-build": "lt-b", "lean-check": "lt-c" },
        subnets: ["subnet-1"],
        securityGroupIds: ["sg-1"],
        maxRunningVms: 4,
        maxJobHoursPerDay: 40,
        debounceSeconds: 120,
        tarballMaxBytes: 1024 * 1024,
        enabledJobTypes: ["lean-build"],
        baseRef: "main",
        contentRepo: "shrincsnet/shrincs.review",
        capRetrySeconds: 300,
        maxDeferrals: 24,
        testPersonIds: [],
      },
      github: { getPr: async () => ({ state: "open", head_sha: SHA, base_ref: "main" }) },
      jobs,
      now: () => new Date("2026-12-19T12:00:00Z"),
      log: () => {},
    } as unknown as DispatcherDeps;
    const dispatcher = new Dispatcher(deps);
    const msg = {
      type: "checker-dispatch" as const,
      kind: "checker-dispatch" as const,
      build_job_id: "nonexistent-build-id",
      checker_type: "lean-check" as const,
      pr: 14,
      head_sha: SHA,
      input_key: "jobs/fake/input.tar.gz",
      input_sha256: "d".repeat(64),
    };
    expect(await dispatcher.handle(msg)).toEqual(["ignored:missing-parent-build"]);

    await jobs.putItem({
      kind: "job",
      job_id: "failed-build-id",
      pr: 14,
      head_sha: SHA,
      job_type: "lean-build",
      role: "job",
      author_id: 99,
      market: "spot",
      attempt: 1,
      state: "FAILED",
      created_at: "2026-12-19T11:00:00Z",
      expires_at: 9999999999,
    });
    expect(await dispatcher.handle({ ...msg, build_job_id: "failed-build-id" })).toEqual(["ignored:build-mismatch"]);
  });

  it("reaper describes both shrincs:role=job and shrincs:role=checker instances", async () => {
    const described: Array<Record<string, string>> = [];
    const compute: Compute = {
      runInstance: async () => "i-1",
      terminate: async () => {},
      describe: async (q) => {
        described.push(q.tags ?? {});
        return q.tags?.["shrincs:role"] === "checker"
          ? [{ id: "i-chk", state: "running", launchTime: new Date("2026-12-19T10:00:00Z"), tags: { "shrincs:role": "checker" } }]
          : [];
      },
    };
    const handler = makeReaperHandler(
      {
        AWS_REGION: "us-east-1",
        JOBS_TABLE: "jobs",
        JOB_QUEUE_URL: "https://sqs/q",
        COLLECTOR_FUNCTION_NAME: "collector",
        MAX_RUNNING_VMS: "4",
      },
      {
        compute,
        invoker: { invoke: async <T = unknown>() => ({} as T), invokeAsync: async () => {} },
        queue: { send: async () => {}, receive: async () => [], delete: async () => {}, sendBatch: async () => ({ ok: [], failed: [] }), deleteBatch: async () => ({ ok: [], failed: [] }) } as unknown as Queue,
        table: { scan: async () => [], scanWithStatus: async () => ({ items: [], truncated: false }), get: async () => undefined, put: async () => true, update: async () => true, delete: async () => {}, query: async () => [] } as unknown as ScannableTable,
        now: () => new Date("2026-12-19T12:00:00Z"),
        emit: () => {},
      },
    );
    await handler({ source: "aws.events" });
    expect(described).toContainEqual({ "shrincs:role": "job" });
    expect(described).toContainEqual({ "shrincs:role": "checker" });
  });

  it("auto-reviewer PDF parser bounds ObjStm header match extraction under dense /N 1 headers", () => {
    const denseHeader = "0 0 ".repeat(200_000);
    const compressed = deflateSync(Buffer.from(denseHeader + "1 0 obj <<>> endobj", "latin1"));
    const pdf = Buffer.concat([
      Buffer.from(`%PDF-1.5\n1 0 obj\n<< /Type /ObjStm /N 1 /First ${denseHeader.length} /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`, "latin1"),
      compressed,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    const t0 = Date.now();
    const res = extractPdfText(pdf);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(typeof res.text).toBe("string");
  });

  it("mail-forwarder parses deeply folded headers in linear time and handles PROCESSING_FAILED / GRAY verdicts safely", async () => {
    const folded = `From: a@example.com\r\nSubject: x\r\n${" a\r\n".repeat(40_000)}\r\nbody`;
    const t0 = Date.now();
    const parsed = parseMessage(Buffer.from(folded, "latin1"));
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(parsed.headers.find((h) => h.name === "subject")?.value.startsWith("x a")).toBe(true);

    const sent: Buffer[] = [];
    const store: HeadableObjectStore = {
      head: async () => ({ size: 100 }),
      get: async () => Buffer.from("From: Alice <alice@example.com>\r\nSubject: Hi\r\n\r\nbody\r\n"),
      put: async () => {},
      putIfAbsent: async () => true,
      delete: async () => {},
      list: async () => [],
    };
    const fwd = makeForwarder(
      { bucket: "b", prefix: "inbound/", forwardFrom: "forwarder@shrincs.review", forwardTo: "owner@example.net", maxRawBytes: 1_000_000 },
      {
        store,
        mail: {
          sendRaw: async (m: { source: string; destinations: string[]; raw: Buffer }) => {
            sent.push(m.raw);
            return "m-1";
          },
        },
        now: () => new Date("2026-12-19T12:00:00Z"),
        log: makeLogger({ fn: "test" }, () => {}),
      },
    );
    const makeEv = (receipt: Record<string, unknown>) => ({
      Records: [{
        EventSource: "aws:sns",
        Sns: {
          MessageId: "s-1",
          Message: JSON.stringify({
            notificationType: "Received",
            mail: { messageId: "id1", source: "alice@example.com", destination: ["ops@shrincs.review"], commonHeaders: { from: ["alice@example.com"] } },
            receipt: { recipients: ["ops@shrincs.review"], action: { type: "S3", bucketName: "b", objectKey: "inbound/id1" }, ...receipt },
          }),
        },
      }],
    });
    expect((await fwd(makeEv({ virusVerdict: { status: "PROCESSING_FAILED" } }))).outcomes).toEqual(["notice-virus"]);
    sent.length = 0;
    expect((await fwd(makeEv({ spfVerdict: { status: "GRAY" }, dkimVerdict: { status: "GRAY" }, dmarcVerdict: { status: "GRAY" } }))).outcomes).toEqual(["forwarded"]);
    expect(sent[0]!.toString("latin1")).toContain("Subject: [UNVERIFIED-SENDER] Hi");
  });

  it("train sanitizeCheckEnv strips operator secrets while keeping benign toolchain variables", () => {
    const clean = sanitizeCheckEnv({
      PATH: "/usr/bin",
      HOME: "/tmp/check-home",
      GH_TOKEN: "ghp_secret",
      GITHUB_TOKEN: "ghs_secret",
      AWS_SECRET_ACCESS_KEY: "aws_secret",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
    });
    expect(clean).toEqual({ PATH: "/usr/bin", HOME: "/tmp/check-home" });
  });
});
