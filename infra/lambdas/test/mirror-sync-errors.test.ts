import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { MirrorsConfig } from "../../../checker/src/mirrors.ts";
import { makeLogger } from "../lib/env.ts";
import {
  describeBrokerTokenError,
  fetchMirrorRepoSlice,
  logMirrorSyncErrors,
  resetMirrorSyncRepoCacheForTests,
} from "../mirror-sync/main.ts";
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

function tarEntry(name: string, data: string | Buffer, type = "0", mode = "0000644"): Buffer {
  const body = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write(`${mode}\0`, 100, 8, "ascii");
  h.write("0000000\0", 108, 8, "ascii");
  h.write("0000000\0", 116, 8, "ascii");
  h.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  h.write("00000000000\0", 136, 12, "ascii");
  h.fill(0x20, 148, 156);
  h.write(type, 156, 1, "ascii");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i]!;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  const pad = (512 - (body.length % 512)) % 512;
  return Buffer.concat([h, body, Buffer.alloc(pad)]);
}

function makeTgz(...entries: Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

describe("mirror-sync warm-container tarball slice cache", () => {
  const cfg = { codeloadBase: "https://codeload.test", contentRepo: "shrincsnet/shrincs.review" };
  const archiveV1 = makeTgz(tarEntry("owner-repo-v1/config/mirrors.yaml", "version: 1\n", "0"));
  const archiveV2 = makeTgz(tarEntry("owner-repo-v2/config/mirrors.yaml", "version: 2\n", "0"));

  it("reuses the extracted slice on 304 Not Modified without re-extracting the tarball", async () => {
    resetMirrorSyncRepoCacheForTests();
    try {
      const lines: string[] = [];
      const log = makeLogger({ lambda: "mirror-sync" }, (line) => lines.push(line));
      const conditionalHeaders: Array<string | null> = [];
      const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        conditionalHeaders.push(headers.get("if-none-match"));
        if (conditionalHeaders.length === 1) {
          return new Response(archiveV1, { status: 200, headers: { etag: '"v1"' } });
        }
        return new Response(null, { status: 304, headers: { etag: '"v1"' } });
      }) as typeof fetch;

      const first = await fetchMirrorRepoSlice(cfg, fetchFn, log, "run-1");
      expect(first).toMatchObject({ cached: true, reused: false });
      expect(conditionalHeaders[0]).toBeNull();
      expect(readFileSync(join(first.dir, "config/mirrors.yaml"), "utf8")).toBe("version: 1\n");

      const second = await fetchMirrorRepoSlice(cfg, fetchFn, log, "run-2");
      expect(second).toEqual({ dir: first.dir, cached: true, reused: true });
      expect(conditionalHeaders[1]).toBe('"v1"');
      expect(lines.filter((l) => l.includes("extracted content slice"))).toHaveLength(1);
      expect(lines.some((l) => l.includes("reused content slice"))).toBe(true);
    } finally {
      resetMirrorSyncRepoCacheForTests();
    }
  });

  it("replaces the cached slice on a new ETag and removes the previous temp directory", async () => {
    resetMirrorSyncRepoCacheForTests();
    try {
      const lines: string[] = [];
      const log = makeLogger({ lambda: "mirror-sync" }, (line) => lines.push(line));
      const conditionalHeaders: Array<string | null> = [];
      const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        conditionalHeaders.push(headers.get("if-none-match"));
        if (conditionalHeaders.length === 1) {
          return new Response(archiveV1, { status: 200, headers: { etag: '"v1"' } });
        }
        if (conditionalHeaders.length === 2) {
          return new Response(archiveV2, { status: 200, headers: { etag: '"v2"' } });
        }
        return new Response(null, { status: 304, headers: { etag: '"v2"' } });
      }) as typeof fetch;

      const first = await fetchMirrorRepoSlice(cfg, fetchFn, log, "run-1");
      const second = await fetchMirrorRepoSlice(cfg, fetchFn, log, "run-2");
      expect(conditionalHeaders[1]).toBe('"v1"');
      expect(second).toMatchObject({ cached: true, reused: false });
      expect(second.dir).not.toBe(first.dir);
      expect(existsSync(first.dir)).toBe(false);
      expect(readFileSync(join(second.dir, "config/mirrors.yaml"), "utf8")).toBe("version: 2\n");

      const third = await fetchMirrorRepoSlice(cfg, fetchFn, log, "run-3");
      expect(third).toEqual({ dir: second.dir, cached: true, reused: true });
      expect(conditionalHeaders[2]).toBe('"v2"');
    } finally {
      resetMirrorSyncRepoCacheForTests();
    }
  });

  it("filters in the extractor, so only the mirror slice counts toward the tar byte limit (2026-12-24 outage)", async () => {
    resetMirrorSyncRepoCacheForTests();
    let sliceDir = "";
    try {
      const lines: string[] = [];
      const log = makeLogger({ lambda: "mirror-sync" }, (line) => lines.push(line));
      const archive = makeTgz(
        tarEntry("owner-repo-v1/tasks/TASK-000001.md", Buffer.alloc(4096, 0x78)),
        tarEntry("owner-repo-v1/config/mirrors.yaml", "version: 1\n", "0"),
      );
      const fetchFn = (async () => new Response(archive, { status: 200 })) as typeof fetch;
      const slice = await fetchMirrorRepoSlice(cfg, fetchFn, log, "run-1");
      sliceDir = slice.dir;
      expect(existsSync(join(slice.dir, "tasks"))).toBe(false);
      const extracted = lines.find((l) => l.includes("extracted content slice"));
      expect(extracted).toBeDefined();
      expect(JSON.parse(extracted!)).toMatchObject({ files: 1, bytes: "version: 1\n".length });
    } finally {
      if (sliceDir) rmSync(sliceDir, { recursive: true, force: true });
      resetMirrorSyncRepoCacheForTests();
    }
  });

  it("does not promote an extraction without an ETag and leaves cleanup to the caller", async () => {
    resetMirrorSyncRepoCacheForTests();
    let sliceDir = "";
    try {
      const log = makeLogger({ lambda: "mirror-sync" }, () => {});
      const fetchFn = (async () => new Response(archiveV1, { status: 200 })) as typeof fetch;
      const slice = await fetchMirrorRepoSlice(cfg, fetchFn, log, "run-1");
      sliceDir = slice.dir;
      expect(slice).toMatchObject({ cached: false, reused: false });
      expect(existsSync(slice.dir)).toBe(true);
    } finally {
      if (sliceDir) rmSync(sliceDir, { recursive: true, force: true });
      resetMirrorSyncRepoCacheForTests();
    }
  });

  it("refetches unconditionally when cached sentinel config/mirrors.yaml is missing or tarUrl changes", async () => {
    resetMirrorSyncRepoCacheForTests();
    try {
      const log = makeLogger({ lambda: "mirror-sync" }, () => {});
      const headersSeen: Array<{ url: string; inm: string | null }> = [];
      const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headersSeen.push({ url: String(input), inm: headers.get("if-none-match") });
        return new Response(archiveV1, { status: 200, headers: { etag: '"v1"' } });
      }) as typeof fetch;

      const first = await fetchMirrorRepoSlice(cfg, fetchFn, log, "run-1");
      expect(first.cached).toBe(true);
      // Corrupt cache by removing config/mirrors.yaml
      rmSync(join(first.dir, "config/mirrors.yaml"), { force: true });
      const repaired = await fetchMirrorRepoSlice(cfg, fetchFn, log, "run-2");
      expect(repaired.reused).toBe(false);
      expect(headersSeen[1]!.inm).toBeNull();
      expect(existsSync(join(repaired.dir, "config/mirrors.yaml"))).toBe(true);

      // Different contentRepo does not send If-None-Match from the first repo
      const other = await fetchMirrorRepoSlice({ ...cfg, contentRepo: "shrincsnet/other" }, fetchFn, log, "run-3");
      expect(other.reused).toBe(false);
      expect(headersSeen[2]!.inm).toBeNull();
    } finally {
      resetMirrorSyncRepoCacheForTests();
    }
  });
});
