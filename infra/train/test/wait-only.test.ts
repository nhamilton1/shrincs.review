// Merge-train wait-only verdict regression: a verification outage parks the PR on its head, never pushes or closes
// it, and the same head retries after the short unavailable park expires.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import { afterAll, expect, it } from "vitest";
import type { GqlPull } from "../src/candidates.ts";
import type { CheckOutcome } from "../src/checks.ts";
import { TrainGit } from "../src/git.ts";
import { TrainGitHub, type GitHubError, type RateLimit } from "../src/github.ts";
import { CheckRunner, StateSink, Train, TrainConfigService, VerdictProvider, type TrainConfig, type VerdictDecision } from "../src/train.ts";

const root = mkdtempSync(join(tmpdir(), "train-wait-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e", GIT_CONFIG_NOSYSTEM: "1", HOME: root };
const g = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: ENV }).trim();

let n = 0;
let remote: string;
let work: string;
let head: string;

function setup() {
  n++;
  remote = join(root, `remote-${n}.git`);
  work = join(root, `work-${n}`);
  const src = join(root, `src-${n}`);
  g(root, "init", "-q", "--bare", "-b", "main", remote);
  g(root, "init", "-q", "-b", "main", src);
  writeFileSync(join(src, "README.md"), "x\n");
  g(src, "add", "-A");
  g(src, "commit", "-qm", "init");
  const base = g(src, "rev-parse", "HEAD");
  g(src, "checkout", "-q", "--detach", base);
  mkdirSync(join(src, "reviews"), { recursive: true });
  writeFileSync(join(src, "reviews", "REV-000001.md"), "review\n");
  g(src, "add", "-A");
  g(src, "commit", "-qm", "PR 1\n\nAgent: t/none\nTask: none\nSigned-off-by: t <t@e>");
  head = g(src, "rev-parse", "HEAD");
  g(src, "push", "-q", remote, "HEAD:refs/pull/1/head");
  g(src, "push", "-q", remote, `${base}:refs/heads/main`);
  return base;
}

function pull(): GqlPull {
  return {
    number: 1, id: "PR_1", isDraft: false, headRefName: "t/TASK-1/1", headRefOid: head, baseRefName: "main", isCrossRepository: true, mergeable: "MERGEABLE",
    changedFiles: 1, isInMergeQueue: false, title: "PR 1", updatedAt: "2026-12-14T10:00:00Z", labels: { nodes: [] }, files: null,
    commits: { nodes: [{ commit: { oid: head, checkSuites: { nodes: [
      { app: { slug: "shrincs-review-bot" }, checkRuns: { nodes: [{ databaseId: 10, name: "shrincs-gate", status: "COMPLETED", conclusion: "SUCCESS", externalId: "pr:1", completedAt: "2026-12-14T10:00:01Z" }] } },
      { app: { slug: "github-actions" }, checkRuns: { nodes: [{ databaseId: 11, name: "record-pr", status: "COMPLETED", conclusion: "SUCCESS", externalId: null, completedAt: null }] } },
    ] } } }] },
  };
}

function ghLayer(lastRate?: RateLimit) {
  return Layer.succeed(
    TrainGitHub.Service,
    TrainGitHub.Service.of({
      graphql: <T>(query: string) => Effect.sync(() => {
        if (query.includes("mergeQueue")) return { repository: { mergeQueue: { entries: { totalCount: 0, nodes: [] } } } } as T;
        if (query.includes("pullRequests(states: OPEN")) return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes: [pull()] } } } as T;
        return { repository: { p1: { ...pull(), state: "OPEN" } } } as T;
      }),
      rest: <T>(path: string): Effect.Effect<T, GitHubError> => Effect.fail(new Error(`unexpected rest call: ${path}`) as unknown as GitHubError),
      gitEnv: () => Effect.succeed({}),
      stats: () => Effect.succeed({ spent: 0, lastRate, rateLimitWaits: 0, restCalls: 0 }),
    }),
  );
}

const sinkLayer = Layer.succeed(StateSink, StateSink.of({ report: () => Effect.void, prState: () => Effect.void }));
const passOutcome: CheckOutcome = { ok: true, steps: [{ name: "validate", ok: true, code: 0, ms: 1, tail: "" }] };
const passLayer = Layer.succeed(CheckRunner, CheckRunner.of({ run: () => Effect.succeed(passOutcome) }));
const cfg = (over: Partial<TrainConfig> = {}): TrainConfig => ({
  mode: "live", owner: "o", name: "r", base: "main", mirrorDir: join(work, "mirror.git"), workDir: work,
  maxBatch: 100, remoteUrl: remote, identity: { name: "train[bot]", email: "train@e" }, closeDropped: true, ...over,
});

for (const [label, waitDecision] of [
  ["lease-unverified failure", { conclusion: "failure", reasons: ["lease-unverified"] }],
  ["green-but-unverified success", { conclusion: "success", reasons: ["ok", "lease-unverified"] }],
] as const) {
  it(`parks a wait-only verdict (${label}) without pushing or closing, then retries the same head`, async () => {
    const base = setup();
    let down = true;
    const verdict = Layer.succeed(VerdictProvider, VerdictProvider.of({
      evaluate: (prs) => Effect.succeed(new Map<number, VerdictDecision>(prs.map((p) => [p.number, down ? waitDecision : { conclusion: "success", reasons: ["ok"] }]))),
    }));
    const baseDeps = Layer.mergeAll(
      Layer.succeed(TrainConfigService, cfg()),
      TrainGit.layer(join(work, "mirror.git")),
      ghLayer(),
      passLayer,
      sinkLayer,
      verdict,
    );
    const layer = Train.layer.pipe(Layer.provide(baseDeps), Layer.merge(TestClock.layer()));
    const out = await Effect.runPromise(Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-15T20:00:00Z"));
      const t = yield* Train.Service;
      yield* t.ensureMirror();
      const first = yield* t.cycle();
      const afterFirst = g(remote, "rev-parse", "main");
      down = false;
      yield* TestClock.adjust(Duration.minutes(3));
      const second = yield* t.cycle();
      return { first, afterFirst, second };
    }).pipe(Effect.provide(layer)));
    expect(out.first.pushed).toBeUndefined();
    expect(out.afterFirst).toBe(base);
    expect(out.first.batch?.verdict).toEqual({ failed: [], unavailable: [1] });
    expect(out.first.batch?.dropped).toEqual([]);
    expect(out.second.pushed).toMatchObject({ prs: [1] });
    expect(out.second.pushed?.prs).toEqual([1]);
  });
}
