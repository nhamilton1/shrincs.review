// The merge-train cycle end to end against a local bare repository standing in for GitHub (ADR 5098).
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Batch } from "../src/batch.ts";
import type { GqlPull } from "../src/candidates.ts";
import type { CheckOutcome } from "../src/checks.ts";
import { TrainGit } from "../src/git.ts";
import { GitHubGraphQLError, GitHubHttpError, TrainGitHub, type GitHubError, type RateLimit } from "../src/github.ts";
import {
  CheckRunner,
  CONFIRM_PUSHED_AFTER_MS,
  createCycleVerdictMemo,
  DEFAULT_COLD_START_MAX_PAGES,
  DEFAULT_GC_TIMEOUT_MS,
  GEOMETRIC_REPACK_MAX_PACKS,
  FETCH_CONCURRENCY,
  FETCH_GROUP_SIZE,
  INITIAL_FETCH_TIMEOUT_MS,
  MAX_SKIPPED_FETCHES,
  PUSH_TIMEOUT_MS,
  selectWaitingRefresh,
  STALE_TEMP_PACK_AGE_MS,
  StateSink,
  Train,
  TrainConfigService,
  VERDICT_PREFETCH_WAIT_MS,
  VerdictProvider,
  verdictPrefetchWaitMs,
  WAITING_REFRESH_LIMIT,
  type TrainConfig,
  type VerdictDecision,
} from "../src/train.ts";

const root = mkdtempSync(join(tmpdir(), "train-cycle-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e", GIT_CONFIG_NOSYSTEM: "1", HOME: root };
const g = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: ENV }).trim();

let n = 0;
let remote: string;
let work: string;
let heads: Map<number, string>;

/** A fresh "GitHub": a bare repo with main and refs/pull/<n>/head for each PR (each adds one review record). */
function setup(prs: number[], extra: Record<number, Record<string, string>> = {}) {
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
  heads = new Map();
  for (const p of prs) {
    g(src, "checkout", "-q", "--detach", base);
    const files = extra[p] ?? { [`reviews/REV-${String(p).padStart(6, "0")}.md`]: `review ${p}\n` };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(src, path, ".."), { recursive: true });
      writeFileSync(join(src, path), text);
    }
    g(src, "add", "-A");
    g(src, "commit", "-qm", `PR ${p}\n\nAgent: t/none\nTask: none\nSigned-off-by: t <t@e>`);
    heads.set(p, g(src, "rev-parse", "HEAD"));
    g(src, "push", "-q", remote, `HEAD:refs/pull/${p}/head`);
  }
  g(src, "push", "-q", remote, `${base}:refs/heads/main`);
  return base;
}

function pull(p: number, over: Partial<GqlPull> = {}): GqlPull {
  const head = heads.get(p)!;
  return {
    number: p, id: `PR_${p}`, isDraft: false, headRefName: `t/TASK-${p}/1`, headRefOid: head, baseRefName: "main", isCrossRepository: true, mergeable: "MERGEABLE",
    changedFiles: 1, isInMergeQueue: false, title: `PR ${p}`, updatedAt: "2026-12-14T10:00:00Z", labels: { nodes: [] }, files: null,
    commits: { nodes: [{ commit: { oid: head, checkSuites: { nodes: [
      { app: { slug: "shrincs-review-bot" }, checkRuns: { nodes: [{ databaseId: p * 10, name: "shrincs-gate", status: "COMPLETED", conclusion: "SUCCESS", externalId: `pr:${p}`, completedAt: `2026-12-14T10:00:${String(p).padStart(2, "0")}Z` }] } },
      { app: { slug: "github-actions" }, checkRuns: { nodes: [{ databaseId: p * 10 + 1, name: "record-pr", status: "COMPLETED", conclusion: "SUCCESS", externalId: null, completedAt: null }] } },
    ] } } }] },
    ...over,
  };
}

/** GraphQL by query shape: the open-PR scan, the per-number refresh and the hold query. */
function fakeGitHubLayer(
  pulls: () => GqlPull[],
  opts: {
    queueEntries?: () => number;
    enqueuedAt?: () => string;
    lastRate?: RateLimit;
    rest?: (path: string, restOpts?: { method?: string; body?: unknown }) => unknown;
    graphql?: (query: string) => unknown;
    gitEnv?: Record<string, string>;
  } = {},
) {
  return Layer.succeed(
    TrainGitHub.Service,
    TrainGitHub.Service.of({
      graphql: <T>(query: string) =>
        Effect.sync(() => {
          if (opts.graphql) return opts.graphql(query) as T;
          if (query.includes("mergeQueue")) {
            const count = opts.queueEntries?.() ?? 0;
            return {
              repository: {
                mergeQueue: {
                  entries: {
                    totalCount: count,
                    nodes: count ? [{ enqueuedAt: opts.enqueuedAt?.() ?? new Date().toISOString() }] : [],
                  },
                },
              },
            } as T;
          }
          if (query.includes("pullRequests(states: OPEN")) {
            return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes: pulls() } } } as T;
          }
          const repo: Record<string, GqlPull> = {};
          for (const p of pulls()) if (query.includes(`p${p.number}: pullRequest`)) repo[`p${p.number}`] = { ...p, state: "OPEN" };
          return { repository: repo } as T;
        }),
      rest: <T>(path: string, restOpts?: { method?: string; body?: unknown }) =>
        Effect.suspend(() => {
          if (!opts.rest) throw new Error(`unexpected rest call: ${path}`);
          // An answer that is an Effect is the outcome itself (a typed GitHub failure in a test).
          const out = (opts.rest as (p: string, o?: { method?: string; body?: unknown }) => unknown)(path, restOpts);
          return (Effect.isEffect(out) ? out : Effect.succeed(out)) as Effect.Effect<T, GitHubError>;
        }),
      gitEnv: () => Effect.succeed(opts.gitEnv ?? {}),
      stats: () => Effect.succeed({ spent: 0, lastRate: opts.lastRate, rateLimitWaits: 0, restCalls: 0 }),
    }),
  );
}

const states: [number, string][] = [];
const sinkLayer = Layer.succeed(
  StateSink,
  StateSink.of({
    report: () => Effect.void,
    prState: (pr, st) => Effect.sync(() => void states.push([pr, st])),
  }),
);
const passOutcome: CheckOutcome = { ok: true, steps: [{ name: "validate", ok: true, code: 0, ms: 1, tail: "" }] };
const passLayer = Layer.succeed(CheckRunner, CheckRunner.of({ run: () => Effect.succeed(passOutcome) }));
const allGreenLayer = Layer.succeed(
  VerdictProvider,
  VerdictProvider.of({
    evaluate: (prs) => Effect.succeed(new Map(prs.map((p) => [p.number, { conclusion: "success" as const, reasons: ["ok"] }]))),
  }),
);

const cfg = (mode: "dry-run" | "live", over: Partial<TrainConfig> = {}): TrainConfig => ({
  mode,
  owner: "o",
  name: "r",
  base: "main",
  mirrorDir: join(work, "mirror.git"),
  workDir: work,
  maxBatch: 100,
  remoteUrl: remote,
  identity: { name: "train[bot]", email: "train@e" },
  ...over,
});

function makeTrainLayer(
  config: TrainConfig,
  ghLayer: Layer.Layer<TrainGitHub.Service>,
  opts: {
    checks?: Layer.Layer<CheckRunner>;
    verdict?: Layer.Layer<VerdictProvider> | null;
  } = {},
) {
  const baseDeps = Layer.mergeAll(
    Layer.succeed(TrainConfigService, config),
    TrainGit.layer(config.mirrorDir),
    ghLayer,
    opts.checks ?? passLayer,
    sinkLayer,
  );
  const fullDeps = opts.verdict === null
    ? baseDeps
    : Layer.mergeAll(baseDeps, opts.verdict ?? allGreenLayer);
  return Train.layer.pipe(Layer.provide(fullDeps));
}

beforeEach(() => void (states.length = 0));

describe("Train.cycle (ADR 5098)", () => {
  it("with holdForQueue it holds while GitHub's queue has entries", async () => {
    const base = setup([1, 2]);
    const layer = makeTrainLayer(cfg("live", { holdForQueue: true }), fakeGitHubLayer(() => [pull(1), pull(2)], { queueEntries: () => 3 }));
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.held).toBe("github-queue-has-3-entries");
    expect(r.batch).toBeUndefined();
    expect(g(remote, "rev-parse", "main")).toBe(base);
  });

  it("by default it pushes while GitHub's queue has entries, and yields once the head of that queue has waited too long", async () => {
    const base = setup([1, 2]);
    const startMs = Date.parse("2026-12-15T12:00:00Z");
    let enqueued = new Date(startMs - 5 * 60_000).toISOString();
    let open = [pull(1)];
    const layer = makeTrainLayer(
      cfg("live", { queueStarveMs: 20 * 60_000 }),
      fakeGitHubLayer(() => open, { queueEntries: () => 1, enqueuedAt: () => enqueued }),
    ).pipe(Layer.merge(TestClock.layer()));

    const { first, after, held } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs);
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const first = yield* t.cycle();
        const after = g(remote, "rev-parse", "main");
        // The same entry has now waited 25 minutes: the train yields to it.
        enqueued = new Date(startMs - 25 * 60_000).toISOString();
        open = [pull(2)];
        const held = yield* t.cycle();
        return { first, after, held };
      }).pipe(Effect.provide(layer)),
    );

    expect(first.held).toBeUndefined();
    expect(first.pushed).toMatchObject({ prs: [1], dryRun: false });
    expect(after).not.toBe(base);
    expect(held.held).toBe("github-queue-entry-waiting-25-min");
    expect(g(remote, "rev-parse", "main")).toBe(after);
  });

  it("stops yielding to a queue entry that stays stuck past the yield window", async () => {
    // 2026-12-26: merge groups without `shrincs-gate` sat in GitHub's queue for about 2 h each and held the train.
    const base = setup([1, 2]);
    const startMs = Date.parse("2026-12-15T12:00:00Z");
    let enqueued = new Date(startMs - 30 * 60_000).toISOString();
    const layer = makeTrainLayer(
      cfg("live", { queueStarveMs: 20 * 60_000, queueYieldMs: 15 * 60_000 }),
      fakeGitHubLayer(() => [pull(1)], { queueEntries: () => 1, enqueuedAt: () => enqueued }),
    ).pipe(Layer.merge(TestClock.layer()));

    const { held, resumed } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs);
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const held = yield* t.cycle();
        // The same entry has now waited 103 minutes, past 20 + 15: it is stuck, so the train pushes again.
        enqueued = new Date(startMs - 103 * 60_000).toISOString();
        const resumed = yield* t.cycle();
        return { held, resumed };
      }).pipe(Effect.provide(layer)),
    );

    expect(held.held).toBe("github-queue-entry-waiting-30-min");
    expect(resumed.held).toBeUndefined();
    expect(resumed.pushed).toMatchObject({ prs: [1], dryRun: false });
    expect(g(remote, "rev-parse", "main")).not.toBe(base);
  });

  it("dry-run builds and checks a batch but never pushes", async () => {
    const base = setup([1, 2]);
    const layer = makeTrainLayer(cfg("dry-run"), fakeGitHubLayer(() => [pull(1), pull(2)]));
    const { r1, r2 } = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const r1 = yield* t.cycle();
        const r2 = yield* t.cycle();
        return { r1, r2 };
      }).pipe(Effect.provide(layer)),
    );
    expect(r1.pushed).toMatchObject({ prs: [1, 2], dryRun: true });
    expect(g(remote, "rev-parse", "main")).toBe(base);
    expect(states).toEqual([[1, "would-merge"], [2, "would-merge"]]);
    // Already reported: not batched again while it stays open.
    expect(r2.candidates).toBe(0);
  });

  it("live pushes one merge commit per PR, a fast-forward of main, with each PR head as a parent", async () => {
    const base = setup([1, 2, 3]);
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2), pull(3)]));
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.pushed).toMatchObject({ prs: [1, 2, 3], dryRun: false });
    const tip = g(remote, "rev-parse", "main");
    expect(tip).toBe(r.pushed!.tip);
    expect(g(remote, "rev-list", "--first-parent", "--count", `${base}..main`)).toBe("3");
    for (const p of [1, 2, 3]) expect(g(remote, "merge-base", "--is-ancestor", heads.get(p)!, "main")).toBe("");
    expect(g(remote, "log", "--first-parent", "--format=%s", `${base}..main`).split("\n")).toEqual(["PR 3 (#3)", "PR 2 (#2)", "PR 1 (#1)"]);
  });

  it("a PR the merge-group gate refuses is left out and the rest is rebuilt, re-checked and pushed in the same cycle", async () => {
    const base = setup([1, 2, 3]);
    const asked: number[][] = [];
    const verdictLayer = Layer.succeed(
      VerdictProvider,
      VerdictProvider.of({
        evaluate: (prs) =>
          Effect.sync(() => {
            asked.push(prs.map((p) => p.number));
            return new Map<number, VerdictDecision>(
              prs.map((p) => [
                p.number,
                p.number === 2
                  ? { conclusion: "failure", reasons: ["lease-invalid"] }
                  : { conclusion: "success", reasons: ["ok"] },
              ]),
            );
          }),
      }),
    );
    let checked = 0;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: () => Effect.sync(() => {
          checked++;
          return passOutcome;
        }),
      }),
    );
    const parkFile = join(work, "parked.json");
    // Exercise the post-build verdict rebuild path; pre-build prefetch filtering is tested below.
    const firstLayer = makeTrainLayer(cfg("live", { parkFile, verdictPrefetch: false }), fakeGitHubLayer(() => [pull(1), pull(2), pull(3)]), {
      checks: checksLayer,
      verdict: verdictLayer,
    });
    const first = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(firstLayer)),
    );
    expect(first.pushed).toMatchObject({ prs: [1, 3], dryRun: false });
    expect(first.batch?.verdict).toEqual({ failed: [2], unavailable: [] });
    expect(first.batch?.dropped).toContainEqual({ number: 2, reason: "gate-failed", detail: "merge-group gate: lease-invalid" });
    expect(checked).toBe(2); // the first tree, then the rebuilt one
    expect(asked).toEqual([[1, 2, 3]]); // the verdict is not asked again for the PRs that passed
    // What reached main is the rebuilt tree: PR 2's head is not in it.
    expect(g(remote, "rev-list", "--first-parent", "--count", `${base}..main`)).toBe("2");
    expect(() => g(remote, "merge-base", "--is-ancestor", heads.get(2)!, "main")).toThrow();

    // A restart keeps PR 2 parked (same head and gate): it is not offered again.
    const secondLayer = makeTrainLayer(cfg("live", { parkFile, verdictPrefetch: false }), fakeGitHubLayer(() => [pull(2)]), {
      checks: checksLayer,
      verdict: verdictLayer,
    });
    const second = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        return yield* t.cycle();
      }).pipe(Effect.provide(secondLayer)),
    );
    expect(second.candidates).toBe(0);
    expect(asked).toHaveLength(1);
  });

  it("when the gate refuses every PR nothing is pushed", async () => {
    const base = setup([1]);
    const verdictLayer = Layer.succeed(
      VerdictProvider,
      VerdictProvider.of({
        evaluate: (prs) => Effect.succeed(new Map(prs.map((p) => [p.number, { conclusion: "failure" as const, reasons: ["no-lease"] }]))),
      }),
    );
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1)]), { verdict: verdictLayer });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.pushed).toBeUndefined();
    expect(g(remote, "rev-parse", "main")).toBe(base);
  });

  it("a check failure that names a record drops that PR only, and the rest is checked again and pushed", async () => {
    setup([1, 2, 3]);
    let calls = 0;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) => Effect.sync(() => {
          calls++;
          return batch.entries.some((e) => e.number === 2)
            ? { ok: false, steps: [{ name: "validate" as const, ok: false, code: 1, ms: 1, tail: "error reviews/REV-000002.md: bad front matter; cite REV-000001\nflag  reviews/REV-000003.md: a warning" }] }
            : passOutcome;
        }),
      }),
    );
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2), pull(3)]), { checks: checksLayer });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(calls).toBe(3); // the batch, PR 2 alone, the batch without it
    expect(r.batch?.dropped).toEqual([{ number: 2, reason: "checks-failed", detail: "bad front matter; cite REV-000001" }]);
    expect(r.batch?.failures).toEqual(["validate: error reviews/REV-000002.md: bad front matter; cite REV-000001"]);
    expect(r.pushed).toMatchObject({ prs: [1, 3] });
  });

  it("offers a PR parked as checks-failed by an earlier release again after a restart, and keeps the other reasons", async () => {
    setup([1, 2]);
    const parkFile = join(work, "parked.json");
    const refuse = Layer.succeed(
      VerdictProvider,
      VerdictProvider.of({
        evaluate: (prs) => Effect.succeed(new Map(prs.map((p) => [p.number, { conclusion: "failure" as const, reasons: ["no-lease"] }]))),
      }),
    );
    const run = (layer: ReturnType<typeof makeTrainLayer>) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const t = yield* Train.Service;
          yield* t.ensureMirror();
          return yield* t.cycle();
        }).pipe(Effect.provide(layer)),
      );
    await run(makeTrainLayer(cfg("live", { parkFile }), fakeGitHubLayer(() => [pull(1), pull(2)]), { verdict: refuse }));
    const rows = JSON.parse(readFileSync(parkFile, "utf8")) as { n: number; key: string; why: string }[];
    expect(rows.map((r) => r.n).sort()).toEqual([1, 2]);
    writeFileSync(parkFile, JSON.stringify(rows.map((r) => (r.n === 1 ? { ...r, why: "checks-failed" } : r))));
    const r = await run(makeTrainLayer(cfg("live", { parkFile }), fakeGitHubLayer(() => [pull(1), pull(2)])));
    expect(r.pushed?.prs).toEqual([1]);
  });

  it("a PR whose ref GitHub does not serve is left out, and the rest is pushed", async () => {
    setup([1, 2, 3, 4]);
    for (const p of [2, 4]) g(remote, "update-ref", "-d", `refs/pull/${p}/head`);
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2), pull(3), pull(4)])))),
    );
    expect(r.pushed?.prs).toEqual([1, 3]);
    expect(r.batch?.dropped).toEqual([{ number: 2, reason: "head-missing" }, { number: 4, reason: "head-missing" }]);
  });

  it("offers a PR the checks refused again after an hour, behind the PRs not tried yet", async () => {
    setup([1, 2]);
    let refuse = true;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: () => Effect.sync(() => (refuse ? { ok: false, steps: [{ name: "validate" as const, ok: false, code: 1, ms: 1, tail: "error reviews/REV-000001.md: bad" }] } : passOutcome)),
      }),
    );
    const prs = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.now());
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const first = yield* t.cycle();
        refuse = false;
        yield* TestClock.adjust(Duration.minutes(61));
        const second = yield* t.cycle();
        const third = yield* t.cycle();
        return [first.pushed?.prs, second.pushed?.prs, third.pushed?.prs];
      }).pipe(
        Effect.provide(
          makeTrainLayer(cfg("live", { maxBatch: 1 }), fakeGitHubLayer(() => [pull(1), pull(2)]), { checks: checksLayer }).pipe(
            Layer.merge(TestClock.layer()),
          ),
        ),
      ),
    );
    expect(prs).toEqual([undefined, [2], [1]]);
  });

  describe("a push git reports as failed", () => {
    const cycle = async (gitEnv: Record<string, string> = {}) => {
      const bases: string[] = [];
      const checks = Layer.succeed(CheckRunner, CheckRunner.of({ run: (b) => Effect.sync(() => (bases.push(b.base), passOutcome)) }));
      const exit = await Effect.runPromiseExit(Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1)], { gitEnv }), { checks }))));
      return { bases, exit };
    };

    it("is not retried when main has not moved", async () => {
      const base = setup([1]);
      writeFileSync(join(remote, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const { bases, exit } = await cycle();
      expect(Exit.isFailure(exit)).toBe(true);
      expect(bases).toEqual([base]);
      expect(states).toEqual([]);
    });

    it("counts as pushed when it landed all the same (a lost connection)", async () => {
      const base = setup([1]);
      const bin = join(root, `late-failure-${n}`);
      mkdirSync(bin);
      const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      writeFileSync(join(bin, "git"), `#!/bin/sh\n${real} "$@" || exit\ncase " $* " in *" push "*) exit 1;; esac\n`, { mode: 0o755 });
      const { bases, exit } = await cycle({ PATH: `${bin}:${process.env.PATH}` });
      expect(Exit.isSuccess(exit) && exit.value.pushed?.tip).toBe(g(remote, "rev-parse", "main"));
      expect(bases).toEqual([base]);
      expect(states).toEqual([[1, "merged"]]);
    });
  });

  it("never pushes a head that moved after the batch was built", async () => {
    const base = setup([1]);
    let moved = false;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: () => Effect.sync(() => {
          moved = true;
          return passOutcome;
        }),
      }),
    );
    const layer = makeTrainLayer(
      cfg("live"),
      fakeGitHubLayer(() => [moved ? pull(1, { headRefOid: "f".repeat(40) }) : pull(1)]),
      { checks: checksLayer },
    );
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.pushed).toBeUndefined();
    expect(r.batch?.dropped).toContainEqual({ number: 1, reason: "head-moved", detail: "changed before the push" });
    expect(g(remote, "rev-parse", "main")).toBe(base);
  });

  it("a head that moves after the build is left out and the rest is rebuilt, checked again and pushed in the same cycle", async () => {
    const base = setup([1, 2, 3]);
    let moved = false;
    let checked = 0;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: () => Effect.sync(() => {
          checked++;
          moved = true;
          return passOutcome;
        }),
      }),
    );
    const layer = makeTrainLayer(
      cfg("live"),
      fakeGitHubLayer(() => [pull(1), moved ? pull(2, { headRefOid: "f".repeat(40) }) : pull(2), pull(3)]),
      { checks: checksLayer },
    );
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.pushed).toMatchObject({ prs: [1, 3], dryRun: false });
    expect(r.batch?.dropped).toContainEqual({ number: 2, reason: "head-moved", detail: "changed before the push" });
    expect(r.batch?.rebuilds).toBe(1);
    expect(checked).toBe(2); // the pushed tree is one the checks passed
    expect(g(remote, "rev-list", "--first-parent", "--count", `${base}..main`)).toBe("2");
    expect(() => g(remote, "merge-base", "--is-ancestor", heads.get(2)!, "main")).toThrow();
  });

  it("two live cycles in a row: pushed PRs are not rebuilt while GitHub still shows them open, new ones are", async () => {
    setup([1, 2, 3]);
    let open = [1, 2];
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => open.map((p) => pull(p)))).pipe(
      Layer.merge(TestClock.layer()),
    );

    const { first, second, third } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-14T12:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const first = yield* t.cycle();
        yield* TestClock.adjust(Duration.seconds(30));
        open = [1, 2, 3]; // 1 and 2 not yet closed by GitHub's push processing; 3 is new
        const second = yield* t.cycle();
        yield* TestClock.adjust(Duration.minutes(11));
        open = [1, 2, 3]; // still open ten minutes later: reported
        const third = yield* t.cycle();
        return { first, second, third };
      }).pipe(Effect.provide(layer)),
    );

    expect(first.pushed?.prs).toEqual([1, 2]);
    expect(second.pushed?.prs).toEqual([3]);
    expect(second.batch?.dropped ?? []).toEqual([]);
    expect(third.unconfirmed?.sort()).toEqual([1, 2, 3]);
    expect(third.candidates).toBe(0);
  });

  it("a poison PR the checks fail without naming it is bisected down and parked; the others still merge", async () => {
    setup([1, 2, 3, 4]);
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) => Effect.sync(() => {
          const bad = batch.entries.some((e) => e.number === 3);
          return { ok: !bad, steps: [{ name: "validate" as const, ok: !bad, code: bad ? 1 : 0, ms: 1, tail: bad ? "TypeError: something broke" : "" }] };
        }),
      }),
    );
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2), pull(3), pull(4)]), { checks: checksLayer });
    const { merged, final } = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const merged: number[] = [];
        for (let i = 0; i < 4; i++) merged.push(...((yield* t.cycle()).pushed?.prs ?? []));
        const final = yield* t.cycle();
        return { merged, final };
      }).pipe(Effect.provide(layer)),
    );
    expect(merged.sort()).toEqual([1, 2, 4]);
    expect(final.candidates).toBe(0); // 3 stays parked until its head or gate changes
  });

  it("re-reads PRs that wait on a check: a PR that turns green without a new updatedAt is picked up", async () => {
    setup([1]);
    let green = false;
    const withoutRecordPr = (): GqlPull => {
      const p = pull(1);
      return {
        ...p,
        commits: {
          nodes: [{
            commit: {
              ...p.commits.nodes[0]!.commit,
              checkSuites: {
                nodes: p.commits.nodes[0]!.commit.checkSuites.nodes.filter((s) => s?.app?.slug !== "github-actions"),
              },
            },
          }],
        },
      };
    };
    let scans = 0;
    const ghLayer = fakeGitHubLayer(() => [], {
      graphql: (query: string) => {
        if (query.includes("mergeQueue")) return { repository: { mergeQueue: { entries: { totalCount: 0 } } } };
        if (query.includes("pullRequests(states: OPEN")) {
          scans++;
          return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes: scans === 1 ? [withoutRecordPr()] : [] } } };
        }
        return { repository: { p1: { ...(green ? pull(1) : withoutRecordPr()), state: "OPEN" } } };
      },
    });
    const layer = makeTrainLayer(cfg("live"), ghLayer).pipe(Layer.merge(TestClock.layer()));

    const { r1, r2, r3 } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-14T12:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const r1 = yield* t.cycle();
        green = true;
        yield* TestClock.adjust(Duration.seconds(60));
        const r2 = yield* t.cycle();
        yield* TestClock.adjust(Duration.minutes(5));
        const r3 = yield* t.cycle();
        return { r1, r2, r3 };
      }).pipe(Effect.provide(layer)),
    );

    expect(r1.candidates).toBe(0);
    expect(r2.candidates).toBe(0); // within 5 minutes: not re-read yet
    expect(r3.pushed?.prs).toEqual([1]);
  });

  it("caps PRs per hour", async () => {
    setup([1, 2, 3]);
    const layer = makeTrainLayer(cfg("dry-run", { maxPerHour: 2 }), fakeGitHubLayer(() => [pull(1), pull(2), pull(3)])).pipe(
      Layer.merge(TestClock.layer()),
    );

    const { r1, r2, r3 } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-14T12:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const r1 = yield* t.cycle();
        yield* TestClock.adjust(Duration.minutes(10));
        const r2 = yield* t.cycle();
        yield* TestClock.adjust(Duration.minutes(51));
        const r3 = yield* t.cycle();
        return { r1, r2, r3 };
      }).pipe(Effect.provide(layer)),
    );

    expect(r1.pushed?.prs).toEqual([1, 2]);
    expect(r2.candidates).toBe(0);
    expect(r3.pushed?.prs).toEqual([3]);
  });

  it("with a token that cannot see the gate's App (the queue App), confirms the gate over REST before batching", async () => {
    setup([1, 2]);
    const hidden = (p: number): GqlPull => {
      const x = pull(p);
      return {
        ...x,
        commits: {
          nodes: [{
            commit: {
              ...x.commits.nodes[0]!.commit,
              checkSuites: {
                nodes: x.commits.nodes[0]!.commit.checkSuites.nodes.map((s, idx) => (idx === 0 ? { ...s!, app: null } : s)),
              },
            },
          }],
        },
      };
    };
    const asked: string[] = [];
    const ghLayer = fakeGitHubLayer(() => [hidden(1), hidden(2)], {
      rest: (path: string) => {
        asked.push(path);
        const sha = /commits\/([0-9a-f]{40})\//.exec(path)![1]!;
        const num = sha === heads.get(1) ? 1 : 2;
        return {
          check_runs: num === 1
            ? [{ id: 10, status: "completed", conclusion: "success", external_id: "pr:1", app: { slug: "shrincs-review-bot" } }]
            : [
              { id: 20, status: "completed", conclusion: "success", external_id: "pr:2", app: { slug: "shrincs-review-bot" } },
              { id: 21, status: "completed", conclusion: "success", external_id: "pr:2", app: { slug: "impostor" } },
            ],
        };
      },
    });
    const layer = makeTrainLayer(cfg("live"), ghLayer);

    const { r1, r2, askedAfterFirst } = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const r1 = yield* t.cycle();
        const askedAfterFirst = [...asked];
        asked.length = 0;
        const r2 = yield* t.cycle();
        return { r1, r2, askedAfterFirst };
      }).pipe(Effect.provide(layer)),
    );

    expect(r1.pushed?.prs).toEqual([1]);
    expect(r1.gateRejected).toEqual([2]);
    expect(askedAfterFirst.every((p) => p.includes("check_name=shrincs-gate"))).toBe(true);
    // Confirmed once per head and gate; PR 2 stays parked.
    expect(r2.candidates).toBe(0);
    expect(asked).toEqual([]);
  });

  it("holds without scanning while the GraphQL budget is below the floor", async () => {
    setup([1]);
    const ghLayer = fakeGitHubLayer(() => [pull(1)], {
      lastRate: { cost: 1, remaining: 2000, resetAt: "2999-01-01T00:00:00Z" },
    });
    const layer = makeTrainLayer(cfg("live", { minGraphqlRemaining: 3000 }), ghLayer);
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.held).toBe("graphql-budget-low-2000");
    expect(r.candidates).toBe(0);
  });

  it("remembers when the last complete scan started, but not a held cycle's or a scan cut short by the budget floor", async () => {
    setup([1]);
    const startMs = Date.parse("2026-12-15T12:00:00Z");
    let rate: RateLimit | undefined;
    let morePages = false;
    const ghLayer = fakeGitHubLayer(() => [pull(1)], {
      get lastRate() {
        return rate;
      },
      graphql: (query) =>
        query.includes("pullRequests(states: OPEN")
          ? { repository: { pullRequests: { pageInfo: { hasNextPage: morePages, endCursor: "c" }, nodes: [pull(1)] } } }
          : { repository: { mergeQueue: null } },
    });
    const layer = makeTrainLayer(cfg("dry-run", { minGraphqlRemaining: 3000 }), ghLayer).pipe(Layer.merge(TestClock.layer()));
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const seen: number[] = [yield* t.lastScanAt()];
        yield* TestClock.setTime(startMs);
        rate = { cost: 1, remaining: 2000, resetAt: "2999-01-01T00:00:00Z" };
        yield* t.cycle(); // held: no scan
        seen.push(yield* t.lastScanAt());
        rate = { cost: 1, remaining: 2000, resetAt: "2000-01-01T00:00:00Z" };
        morePages = true;
        yield* t.cycle(); // the scan stops at the floor after one page
        seen.push(yield* t.lastScanAt());
        rate = undefined;
        morePages = false;
        yield* TestClock.setTime(startMs + 60_000);
        yield* t.cycle();
        seen.push(yield* t.lastScanAt());
        return seen;
      }).pipe(Effect.provide(layer)),
    );
    expect(seen).toEqual([0, 0, 0, startMs + 60_000]);
  });

  it("refuses live mode without the hygiene verdict", async () => {
    setup([]);
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => []), { verdict: null });
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        yield* Train.Service;
      }).pipe(Effect.provide(layer)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = Cause.findError(exit.cause);
      expect(Result.isSuccess(err)).toBe(true);
      if (Result.isSuccess(err)) {
        expect(err.success).toMatchObject({ _tag: "Train.ConfigError" });
      }
    }
  });

  it("does not drop or close a PR that a batch failure names but that passes alone (another PR caused the clash)", async () => {
    setup([1, 2]);
    const restCalls: string[] = [];
    const ghLayer = fakeGitHubLayer(() => [pull(1), pull(2)], {
      rest: ((path: string) => {
        restCalls.push(path);
        return {};
      }) as unknown as (path: string) => unknown,
    });
    // A cross-record rule: the two PRs fail only together, and the error names PR 2's record.
    const checkLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) =>
          Effect.succeed(
            batch.entries.length > 1
              ? { ok: false, steps: [{ name: "validate", ok: false, code: 1, ms: 1, tail: "error reviews/REV-000002.md: [follow-up.duplicate] duplicates another record" }] }
              : passOutcome,
          ),
      }),
    );
    const layer = makeTrainLayer(cfg("live", { closeDropped: true }), ghLayer, { checks: checkLayer });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.batch?.dropped).toEqual([]);
    expect(r.pushed?.prs).toEqual([1]);
    expect(restCalls.filter((p) => p.startsWith("/repos/o/r/pulls/2"))).toEqual([]);
  });
  it("auto-closes PRs dropped for checks-failed with structured feedback when closeDropped is enabled, without closing transient head-missing drops", async () => {
    setup([1, 2]);
    const restCalls: { path: string; method?: string; body?: unknown }[] = [];
    const ghLayer = fakeGitHubLayer(() => [pull(1), pull(2)], {
      rest: ((path: string, restOpts?: { method?: string; body?: unknown }) => {
        restCalls.push({ path, method: restOpts?.method, body: restOpts?.body });
        return {};
      }) as unknown as (path: string) => unknown,
    });
    const checkLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) =>
          Effect.succeed(
            batch.entries.some((e) => e.number === 1)
              ? { ok: false, steps: [{ name: "validate", ok: false, code: 1, ms: 1, tail: "error reviews/REV-000001.md: [schema.missing] missing field" }] }
              : passOutcome,
          ),
      }),
    );
    const layer = makeTrainLayer(cfg("live", { closeDropped: true }), ghLayer, { checks: checkLayer });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.pushed?.prs).toEqual([2]);
    expect(r.batch?.dropped).toContainEqual(expect.objectContaining({ number: 1, reason: "checks-failed" }));
    expect(restCalls).toEqual([
      expect.objectContaining({ path: "/repos/o/r/pulls/1/reviews", method: "POST" }),
      expect.objectContaining({ path: "/repos/o/r/pulls/1", method: "PATCH", body: { state: "closed" } }),
    ]);
  });

  describe("a failed close of a dropped PR", () => {
    const failPr1 = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) =>
          Effect.succeed(
            batch.entries.some((e) => e.number === 1)
              ? { ok: false, steps: [{ name: "validate", ok: false, code: 1, ms: 1, tail: "error reviews/REV-000001.md: [schema.missing] missing field" }] }
              : passOutcome,
          ),
      }),
    );

    /** Two cycles; the first `failures` answers to `step` fail with a 502. Returns the REST calls and the log lines. */
    const twoCycles = async (step: "POST" | "PATCH", failures = 1, firstHead = true) => {
      setup([1, 2]);
      const calls: string[] = [];
      let left = failures;
      let open = [pull(1), pull(2)];
      const ghLayer = fakeGitHubLayer(() => open, {
        rest: ((path: string, o?: { method?: string }) => {
          calls.push(`${o?.method} ${path}`);
          if (o?.method === step && left > 0) {
            left--;
            return Effect.fail(new GitHubHttpError({ status: 502, path, message: "HTTP 502" }));
          }
          return {};
        }) as unknown as (path: string) => unknown,
      });
      const logs: Record<string, unknown>[] = [];
      const capture = Logger.make(({ message, fiber }) => {
        const msg = Array.isArray(message) ? message.join(" ") : String(message);
        logs.push({ msg, ...fiber.getRef(References.CurrentLogAnnotations) });
      });
      const layer = makeTrainLayer(cfg("live", { closeDropped: true }), ghLayer, { checks: failPr1 });
      await Effect.runPromise(
        Effect.gen(function* () {
          const t = yield* Train.Service;
          yield* t.ensureMirror();
          yield* t.cycle();
          // The author pushed a fix before the next cycle: PR 1 now has another head.
          if (!firstHead) open = [pull(1, { headRefOid: "f".repeat(40), updatedAt: "2026-12-14T11:00:00Z" }), pull(2)];
          yield* t.cycle();
        }).pipe(Effect.provide(Layer.mergeAll(layer, Logger.layer([capture])))),
      );
      return { calls: calls.filter((c) => c.includes("/pulls/1")), logs: logs.filter((l) => l.msg === "train.close-dropped-failed") };
    };

    it("is logged and sent again on the next cycle, without posting the comment twice", async () => {
      const { calls, logs } = await twoCycles("PATCH");
      expect(calls).toEqual([
        "POST /repos/o/r/pulls/1/reviews",
        "PATCH /repos/o/r/pulls/1",
        "PATCH /repos/o/r/pulls/1",
      ]);
      expect(logs).toEqual([
        expect.objectContaining({ pr: 1, step: "close", error: "TrainGitHub.HttpError", status: 502, attempt: 1, final: false }),
      ]);
    });

    it("still closes when the comment fails, and posts the comment on the next cycle", async () => {
      const { calls, logs } = await twoCycles("POST");
      expect(calls).toEqual([
        "POST /repos/o/r/pulls/1/reviews",
        "PATCH /repos/o/r/pulls/1",
        "POST /repos/o/r/pulls/1/reviews",
      ]);
      expect(logs).toEqual([expect.objectContaining({ pr: 1, step: "comment", status: 502 })]);
    });

    it("is not sent again once the author has pushed a new head", async () => {
      const { calls } = await twoCycles("PATCH", 1, false);
      expect(calls).toEqual(["POST /repos/o/r/pulls/1/reviews", "PATCH /repos/o/r/pulls/1"]);
    });
  });

  it("defers intra-batch follow-up.duplicate collisions without a solo checks.run", async () => {
    setup([1, 2]);
    let calls = 0;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) => Effect.sync(() => {
          calls++;
          if (batch.entries.length === 2) {
            return {
              ok: false,
              steps: [{
                name: "validate" as const,
                ok: false,
                code: 1,
                ms: 1,
                tail: "error reviews/REV-000002.md: [follow-up.duplicate] follow_ups[0] (LEAD-auto-REV-000002-1) duplicates LEAD-auto-REV-000001-1; link to it in your notes instead",
              }],
            };
          }
          return passOutcome;
        }),
      }),
    );
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2)]), { checks: checksLayer });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.pushed?.prs).toEqual([1]);
    expect(r.batch?.dropped).toEqual([]);
    // Only 2 checks.run calls (initial 2-PR batch + rebuilt 1-PR batch); no solo recheck of PR 2.
    expect(calls).toBe(2);
  });

  describe("SEC-05 non-fast-forward push replay re-verifies freshness and train.verdict", () => {
    /** Push an external commit directly onto `remote`'s `main`, forcing the train's next push to get non-fast-forward. */
    function advanceRemoteMain(files: Record<string, string>) {
      const adv = join(root, `adv-${++n}`);
      g(root, "clone", "-q", remote, adv);
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(adv, path, ".."), { recursive: true });
        writeFileSync(join(adv, path), text);
      }
      g(adv, "add", "-A");
      g(adv, "commit", "-qm", "concurrent main push");
      g(adv, "push", "-q", "origin", "main");
      return g(remote, "rev-parse", "main");
    }

    it("re-runs refresh on NFF replay, drops a PR that moved/closed during replay, re-runs verdict, and pushes only the surviving PR", async () => {
      setup([1, 2]);
      let pr2Moved = false;
      const verdictCalls: number[][] = [];
      let mainAdvanced = false;
      const verdictLayer = Layer.succeed(
        VerdictProvider,
        VerdictProvider.of({
          evaluate: (prs) =>
            Effect.sync(() => {
              verdictCalls.push(prs.map((p) => p.number));
              if (!mainAdvanced) {
                mainAdvanced = true;
                advanceRemoteMain({ "site/other.ts": "moved\n" });
                pr2Moved = true;
              }
              return new Map<number, VerdictDecision>(prs.map((p) => [p.number, { conclusion: "success", reasons: ["ok"] }]));
            }),
        }),
      );
      const ghLayer = fakeGitHubLayer(() => [
        pull(1),
        pr2Moved ? pull(2, { headRefOid: "e".repeat(40) }) : pull(2),
      ]);
      // The move is simulated at the verdict step, just before the push: keep that step the first verdict call here.
      const layer = makeTrainLayer(cfg("live", { verdictPrefetch: false }), ghLayer, { verdict: verdictLayer });
      const r = await Effect.runPromise(
        Effect.gen(function* () {
          const t = yield* Train.Service;
          yield* t.ensureMirror();
          return yield* t.cycle();
        }).pipe(Effect.provide(layer)),
      );
      expect(r.pushed).toMatchObject({ prs: [1], dryRun: false });
      expect(r.batch?.dropped).toContainEqual({ number: 2, reason: "head-moved", detail: "changed during push replay" });
      expect(states).toContainEqual([2, "dropped"]);
      expect(states).toContainEqual([1, "merged"]);
      // Verdict was evaluated once before initial push ([1, 2]) AND again on replay for the surviving PR ([1]).
      expect(verdictCalls).toEqual([[1, 2], [1]]);
      expect(() => g(remote, "merge-base", "--is-ancestor", heads.get(2)!, "main")).toThrow();
      expect(g(remote, "merge-base", "--is-ancestor", heads.get(1)!, "main")).toBe("");
    });

    describe("verdict prefetch", () => {
      const run = (layer: ReturnType<typeof makeTrainLayer>) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const t = yield* Train.Service;
            yield* t.ensureMirror();
            return yield* t.cycle();
          }).pipe(Effect.provide(layer)),
        );
      const recording = (decide: (n: number, call: number) => VerdictDecision) => {
        const calls: { ids: number[]; batchId: string }[] = [];
        const layer = Layer.succeed(
          VerdictProvider,
          VerdictProvider.of({
            evaluate: (prs, batchId) =>
              Effect.sync(() => {
                calls.push({ ids: prs.map((p) => p.number), batchId });
                return new Map<number, VerdictDecision>(prs.map((p) => [p.number, decide(p.number, calls.length)]));
              }),
          }),
        );
        return { calls, layer };
      };

      it("asks every candidate once, before the build, and the verdict step reuses those answers", async () => {
        setup([1, 2]);
        const v = recording(() => ({ conclusion: "success", reasons: ["ok"] }));
        const r = await run(makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2)]), { verdict: v.layer }));
        expect(r.pushed).toMatchObject({ prs: [1, 2], dryRun: false });
        expect(v.calls).toHaveLength(1);
        expect(v.calls[0]!.ids.sort()).toEqual([1, 2]);
        expect(v.calls[0]!.batchId).toMatch(/^train-pre-/);
      });

      it("asks again at the verdict step for a PR whose early answer was unavailable", async () => {
        setup([1, 2]);
        const v = recording((n, call) =>
          n === 2 && call === 1 ? { conclusion: "unavailable", reasons: [] } : { conclusion: "success", reasons: ["ok"] });
        const r = await run(makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2)]), { verdict: v.layer }));
        expect(v.calls.map((c) => c.ids)).toEqual([[1, 2], [2]]);
        expect(r.pushed).toMatchObject({ prs: [1, 2], dryRun: false });
      });

      it("never pushes a PR whose early verdict failed", async () => {
        setup([1, 2]);
        const v = recording((n) =>
          n === 2 ? { conclusion: "failure", reasons: ["lease-revoked"] } : { conclusion: "success", reasons: ["ok"] });
        const r = await run(makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2)]), { verdict: v.layer }));
        expect(r.pushed).toMatchObject({ prs: [1], dryRun: false });
        expect(r.batch?.dropped).toContainEqual({ number: 2, reason: "gate-failed", detail: "merge-group gate: lease-revoked" });
        expect(() => g(remote, "merge-base", "--is-ancestor", heads.get(2)!, "main")).toThrow();
      });
    });

    it("drops, parks, and closes a PR whose replayed train.verdict fails while rebuilding and pushing surviving PRs (and pushes nothing when all fail)", async () => {
      setup([1, 2]);
      let verdictAttempt = 0;
      const restCalls: { path: string; method?: string; body?: unknown }[] = [];
      const verdictLayer = Layer.succeed(
        VerdictProvider,
        VerdictProvider.of({
          evaluate: (prs) =>
            Effect.sync(() => {
              verdictAttempt++;
              if (verdictAttempt === 1) {
                advanceRemoteMain({ "governance/policy.yaml": "updated\n" });
                return new Map<number, VerdictDecision>(prs.map((p) => [p.number, { conclusion: "success", reasons: ["ok"] }]));
              }
              return new Map<number, VerdictDecision>(
                prs.map((p) => [
                  p.number,
                  p.number === 2
                    ? { conclusion: "failure", reasons: ["lease-revoked"] }
                    : { conclusion: "success", reasons: ["ok"] },
                ]),
              );
            }),
        }),
      );
      const ghLayer = fakeGitHubLayer(() => [pull(1), pull(2)], {
        rest: ((path: string, restOpts?: { method?: string; body?: unknown }) => {
          restCalls.push({ path, method: restOpts?.method, body: restOpts?.body });
          return {};
        }) as unknown as (path: string) => unknown,
      });
      const layer = makeTrainLayer(cfg("live", { closeDropped: true }), ghLayer, { verdict: verdictLayer });
      const r = await Effect.runPromise(
        Effect.gen(function* () {
          const t = yield* Train.Service;
          yield* t.ensureMirror();
          return yield* t.cycle();
        }).pipe(Effect.provide(layer)),
      );
      expect(verdictAttempt).toBe(2);
      expect(r.pushed).toMatchObject({ prs: [1], dryRun: false });
      expect(r.batch?.verdict).toEqual({ failed: [2], unavailable: [] });
      expect(r.batch?.dropped).toContainEqual({ number: 2, reason: "gate-failed", detail: "merge-group gate: lease-revoked" });
      expect(() => g(remote, "merge-base", "--is-ancestor", heads.get(2)!, "main")).toThrow();
      expect(g(remote, "merge-base", "--is-ancestor", heads.get(1)!, "main")).toBe("");
      expect(states).toContainEqual([2, "dropped"]);
      expect(states).toContainEqual([1, "merged"]);
      expect(restCalls).toEqual([
        expect.objectContaining({ path: "/repos/o/r/pulls/2/reviews", method: "POST" }),
        expect.objectContaining({ path: "/repos/o/r/pulls/2", method: "PATCH", body: { state: "closed" } }),
      ]);

      // When every PR in the replay fails train.verdict, nothing is pushed and main stays at the moved tip.
      setup([3]);
      let movedTipAllFail = "";
      let attemptAllFail = 0;
      const allFailVerdict = Layer.succeed(
        VerdictProvider,
        VerdictProvider.of({
          evaluate: (prs) =>
            Effect.sync(() => {
              attemptAllFail++;
              if (attemptAllFail === 1) {
                movedTipAllFail = advanceRemoteMain({ "governance/policy.yaml": "updated-again\n" });
                return new Map<number, VerdictDecision>(prs.map((p) => [p.number, { conclusion: "success", reasons: ["ok"] }]));
              }
              return new Map<number, VerdictDecision>(prs.map((p) => [p.number, { conclusion: "failure", reasons: ["lease-revoked"] }]));
            }),
        }),
      );
      const rAllFail = await Effect.runPromise(
        Effect.gen(function* () {
          const t = yield* Train.Service;
          yield* t.ensureMirror();
          return yield* t.cycle();
        }).pipe(
          Effect.provide(
            makeTrainLayer(cfg("live", { closeDropped: true }), fakeGitHubLayer(() => [pull(3)], { rest: () => ({}) }), {
              verdict: allFailVerdict,
            }),
          ),
        ),
      );
      expect(rAllFail.pushed).toBeUndefined();
      expect(g(remote, "rev-parse", "main")).toBe(movedTipAllFail);
    });

    it("caps per-cycle close writes and circuit-breaks on 403 secondary rate limits without blocking batch pushes", async () => {
      setup([1, 2, 3, 4]);
      const restCalls: string[] = [];
      let fail403 = true;
      const ghLayer = fakeGitHubLayer(() => [pull(1), pull(2), pull(3), pull(4)], {
        rest: ((path: string, o?: { method?: string }) => {
          restCalls.push(`${o?.method} ${path}`);
          if (fail403 && o?.method === "POST") {
            return Effect.fail(new GitHubHttpError({ status: 403, path, message: "You have exceeded a secondary rate limit." }));
          }
          return {};
        }) as unknown as (path: string) => unknown,
      });
      const checkLayer = Layer.succeed(
        CheckRunner,
        CheckRunner.of({
          run: (batch: Batch) =>
            Effect.succeed(
              batch.entries.some((e) => e.number <= 3)
                ? {
                  ok: false,
                  steps: [{
                    name: "validate",
                    ok: false,
                    code: 1,
                    ms: 1,
                    tail: [1, 2, 3]
                      .filter((k) => batch.entries.some((e) => e.number === k))
                      .map((k) => `error reviews/REV-00000${k}.md: [schema.missing] missing field`)
                      .join("\n"),
                  }],
                }
                : passOutcome,
            ),
        }),
      );
      const layer = makeTrainLayer(cfg("live", { closeDropped: true, maxClosesPerCycle: 2 }), ghLayer, { checks: checkLayer }).pipe(
        Layer.merge(TestClock.layer()),
      );
      const r = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-20T12:00:00Z"));
          const t = yield* Train.Service;
          yield* t.ensureMirror();
          const first = yield* t.cycle();
          fail403 = false;
          // Advance past the 60 s close rate-limit cooldown, then drain up to maxClosesPerCycle (2) in cycle 2.
          yield* TestClock.adjust(Duration.seconds(61));
          yield* t.cycle();
          return first;
        }).pipe(Effect.provide(layer)),
      );
      expect(r.pushed?.prs).toEqual([4]);
      // Cycle 1 stopped immediately after PR 1's 403 on POST (skipping PATCH on PR 1 and deferring PRs 2 & 3);
      // Cycle 2 drained 2 of the 3 pending closes under maxClosesPerCycle=2.
      expect(restCalls.filter((c) => c.startsWith("POST "))).toHaveLength(3);
      expect(restCalls.filter((c) => c.startsWith("PATCH "))).toHaveLength(2);
    });

    it("parks, records prState, and auto-closes a PR that conflicts during NFF push replay buildChecked", async () => {
      setup([1, 2]);
      let mainAdvanced = false;
      const restCalls: { path: string; method?: string; body?: unknown }[] = [];
      const verdictLayer = Layer.succeed(
        VerdictProvider,
        VerdictProvider.of({
          evaluate: (prs) =>
            Effect.sync(() => {
              if (!mainAdvanced) {
                mainAdvanced = true;
                // Conflict directly with PR 2's file on main.
                advanceRemoteMain({ "reviews/REV-000002.md": "conflicting content\n" });
              }
              return new Map<number, VerdictDecision>(prs.map((p) => [p.number, { conclusion: "success", reasons: ["ok"] }]));
            }),
        }),
      );
      const ghLayer = fakeGitHubLayer(() => [pull(1), pull(2)], {
        rest: ((path: string, restOpts?: { method?: string; body?: unknown }) => {
          restCalls.push({ path, method: restOpts?.method, body: restOpts?.body });
          return {};
        }) as unknown as (path: string) => unknown,
      });
      const layer = makeTrainLayer(cfg("live", { closeDropped: true }), ghLayer, { verdict: verdictLayer });
      const r = await Effect.runPromise(
        Effect.gen(function* () {
          const t = yield* Train.Service;
          yield* t.ensureMirror();
          return yield* t.cycle();
        }).pipe(Effect.provide(layer)),
      );
      expect(r.pushed).toMatchObject({ prs: [1], dryRun: false });
      expect(r.batch?.dropped).toContainEqual({ number: 2, reason: "conflict" });
      expect(states).toContainEqual([2, "dropped"]);
      expect(restCalls).toEqual([
        expect.objectContaining({ path: "/repos/o/r/pulls/2/reviews", method: "POST" }),
        expect.objectContaining({ path: "/repos/o/r/pulls/2", method: "PATCH", body: { state: "closed" } }),
      ]);
    });
  });

  it("confirmedGates cache key includes PR number so two PRs with identical headOid cannot share REST confirmation", async () => {
    setup([1, 2]);
    // Point PR 2 at PR 1's exact head commit on remote.
    const sharedHead = heads.get(1)!;
    g(remote, "update-ref", "refs/pull/2/head", sharedHead);
    heads.set(2, sharedHead);
    const sameGateAt = "2026-12-14T10:00:01Z";
    const hiddenShared = (p: number): GqlPull => ({
      ...pull(p),
      headRefOid: sharedHead,
      commits: {
        nodes: [{
          commit: {
            oid: sharedHead,
            checkSuites: {
              nodes: [
                {
                  app: null,
                  checkRuns: {
                    nodes: [{ databaseId: 10, name: "shrincs-gate", status: "COMPLETED", conclusion: "SUCCESS", externalId: `pr:${p}`, completedAt: sameGateAt }],
                  },
                },
                {
                  app: { slug: "github-actions" },
                  checkRuns: {
                    nodes: [{ databaseId: 11, name: "record-pr", status: "COMPLETED", conclusion: "SUCCESS", externalId: null, completedAt: null }],
                  },
                },
              ],
            },
          },
        }],
      },
    });
    const asked: string[] = [];
    const ghLayer = fakeGitHubLayer(() => [hiddenShared(1), hiddenShared(2)], {
      rest: (path: string) => {
        asked.push(path);
        // Only PR 1 has a legitimate bot gate (`external_id: "pr:1"`).
        return {
          check_runs: [{ id: 10, status: "completed", conclusion: "success", external_id: "pr:1", app: { slug: "shrincs-review-bot" } }],
        };
      },
    });
    const layer = makeTrainLayer(cfg("live"), ghLayer);
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    // Both PR 1 and PR 2 were checked over REST; PR 2 was rejected because external_id is "pr:1" not "pr:2".
    expect(asked).toHaveLength(2);
    expect(r.pushed?.prs).toEqual([1]);
    expect(r.gateRejected).toEqual([2]);
  });

  it("strips backticks from detail in formatTrainCloseComment so untrusted output cannot break out of inline code spans", async () => {
    setup([1, 2]);
    const bodies: string[] = [];
    const ghLayer = fakeGitHubLayer(() => [pull(1), pull(2)], {
      rest: ((path: string, restOpts?: { method?: string; body?: { body?: string } }) => {
        if (path.endsWith("/reviews") && restOpts?.body?.body) bodies.push(restOpts.body.body);
        return {};
      }) as unknown as (path: string) => unknown,
    });
    const checkLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) =>
          Effect.succeed(
            batch.entries.some((e) => e.number === 1)
              ? { ok: false, steps: [{ name: "validate", ok: false, code: 1, ms: 1, tail: "error reviews/REV-000001.md: bad `](https://evil.example)` @mention" }] }
              : passOutcome,
          ),
      }),
    );
    const layer = makeTrainLayer(cfg("live", { closeDropped: true }), ghLayer, { checks: checkLayer });
    await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("**Validation detail:** `bad ](https://evil.example) mention`");
    expect(bodies[0]).not.toContain("`](https://evil.example)`");
  });

  it("holds out an evidence PR whose GraphQL file list was omitted when Actions never ran (SEC-18 grace-period defense)", async () => {
    setup([1, 2], {
      1: { "reviews/REV-000001.md": "ok\n" },
      2: { "findings/FND-000002/finding.md": "f\n", "findings/FND-000002/evidence/repro.sh": "echo hi\n" },
    });
    // PR 2 has zero Actions runs and enters only via the missing-Actions grace period, with >20 files hiding evidence.
    const pr2NoActions = pull(2, {
      files: null,
      changedFiles: 25,
      commits: {
        nodes: [{
          commit: {
            oid: heads.get(2)!,
            checkSuites: {
              nodes: [{
                app: { slug: "shrincs-review-bot" },
                checkRuns: {
                  nodes: [{ databaseId: 20, name: "shrincs-gate", status: "COMPLETED", conclusion: "SUCCESS", externalId: "pr:2", completedAt: "2026-12-14T10:00:02Z" }],
                },
              }],
            },
          },
        }],
      },
    });
    const layer = makeTrainLayer(
      cfg("live", { allowMissingActionsAfterMs: 10 * 60_000 }),
      fakeGitHubLayer(() => [pull(1), pr2NoActions]),
    ).pipe(Layer.merge(TestClock.layer()));
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-14T10:15:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.pushed?.prs).toEqual([1]);
    expect(() => g(remote, "merge-base", "--is-ancestor", heads.get(2)!, "main")).toThrow();
  });

  it("drops main-proven follow-up.duplicate and prior-work.citation-required failures without solo checks", async () => {
    setup([1, 2, 3, 4]);
    let calls = 0;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) => Effect.sync(() => {
          calls++;
          if (batch.entries.length === 4) {
            return {
              ok: false,
              steps: [{
                name: "validate" as const,
                ok: false,
                code: 1,
                ms: 1,
                tail: [
                  "error reviews/REV-000002.md: [follow-up.duplicate] follow_ups[0] (LEAD-auto-REV-000002-1) duplicates LEAD-auto-GRV-050001-1; link to it in your notes instead",
                  "error reviews/REV-000003.md: [prior-work.citation-required] target IMP-ext-fiat-crypto already has prior swarm records (GRV-049975); cite at least one in front-matter links (type cites or refines) or prior_art and state how your check extends or differs from it (keep project IDs out of a finding's first four plain-writing sections)",
                  "error reviews/REV-000004.md: [follow-up.duplicate] follow_ups[0] (LEAD-auto-REV-000004-1) duplicates LEAD-auto-REV-000001-1; link to it in your notes instead",
                ].join("\n"),
              }],
            };
          }
          return passOutcome;
        }),
      }),
    );
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2), pull(3), pull(4)]), { checks: checksLayer });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.pushed?.prs).toEqual([1]);
    // PR 2 (dup on main) and PR 3 (prior-work on main) dropped directly; PR 4 (intra-batch dup with PR 1) deferred.
    expect((r.batch?.dropped ?? []).map((d) => ({ number: d.number, reason: d.reason }))).toEqual([
      { number: 2, reason: "checks-failed" },
      { number: 3, reason: "checks-failed" },
    ]);
    // Exactly 2 checks.run calls (initial 4-PR batch + rebuilt 1-PR batch): ZERO solo rechecks!
    expect(calls).toBe(2);
  });

  it("drops older-ID batch PRs blamed via already-merged main records without blind bisection", async () => {
    setup([1, 2, 3, 4], {
      1: { "graveyard/GRV-076289.md": "grv 1\n" },
      2: { "graveyard/GRV-076000.md": "grv 2\n" },
    });
    let calls = 0;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) => Effect.sync(() => {
          calls++;
          const nums = batch.entries.map((e) => e.number);
          const lines: string[] = [];
          if (nums.includes(1)) {
            // PR 1 sits at index 0 (older PR) with lower ID GRV-076289 colliding with already-merged GRV-082242 on main.
            lines.push(
              "error graveyard/GRV-082242.md: [follow-up.duplicate] follow_ups[1] (LEAD-auto-GRV-082242-2) duplicates LEAD-auto-GRV-076289-1; link to it in your notes instead",
            );
          }
          if (nums.includes(2)) {
            // PR 2 adds an older-dated record GRV-076000 that causes an already-merged finding on main to fail prior-work.citation-required.
            lines.push(
              "error findings/FND-130000/finding.md: [prior-work.citation-required] target IMP-ext-p521 already has prior swarm records (GRV-076000); cite at least one in front-matter links (type cites or refines) or prior_art and state how your check extends or differs from it (keep project IDs out of a finding's first four plain-writing sections)",
            );
          }
          return lines.length > 0
            ? { ok: false, steps: [{ name: "validate" as const, ok: false, code: 1, ms: 1, tail: lines.join("\n") }] }
            : passOutcome;
        }),
      }),
    );
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2), pull(3), pull(4)]), { checks: checksLayer });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.pushed?.prs).toEqual([3, 4]);
    expect((r.batch?.dropped ?? []).map((d) => ({ number: d.number, reason: d.reason }))).toEqual([
      { number: 1, reason: "checks-failed" },
      { number: 2, reason: "checks-failed" },
    ]);
    expect(r.batch?.dropped[0]?.detail).toContain("graveyard/GRV-082242.md: [follow-up.duplicate]");
    expect(r.batch?.dropped[1]?.detail).toContain("findings/FND-130000/finding.md: [prior-work.citation-required]");
    // The first batch run, one solo check for the citation error, and the clean rebuild: no blind halving.
    expect(calls).toBe(3);
    expect(r.batch?.rebuilds).toBe(1);
  });

  it("defers 30-minute full rescan while a full batch is already ready, then rescans at the 2-hour cap", async () => {
    setup([1, 2, 3]);
    const allPulls = [
      pull(1, { updatedAt: "2026-12-14T10:00:03Z" }),
      pull(2, { updatedAt: "2026-12-14T10:00:02Z" }),
      pull(3, { updatedAt: "2026-12-14T10:00:01Z" }),
    ];
    let scanPages = 0;
    const ghLayer = Layer.succeed(
      TrainGitHub.Service,
      TrainGitHub.Service.of({
        graphql: ((q: string, vars?: Record<string, unknown>) => {
          if (q.includes("mergeQueue")) return Effect.succeed({ repository: { mergeQueue: { entries: { totalCount: 0, nodes: [] } } } });
          if (q.includes("pullRequests(")) {
            scanPages++;
            const after = vars?.after as string | null | undefined;
            if (!after) {
              return Effect.succeed({
                repository: { pullRequests: { nodes: [allPulls[0]!, allPulls[1]!], pageInfo: { hasNextPage: true, endCursor: "p2" } } },
              });
            }
            return Effect.succeed({
              repository: { pullRequests: { nodes: [allPulls[2]!], pageInfo: { hasNextPage: false, endCursor: null } } },
            });
          }
          const repoObj: Record<string, GqlPull | null> = {};
          for (const p of allPulls) repoObj[`p${p.number}`] = p;
          return Effect.succeed({ repository: repoObj });
        }) as never,
        rest: () => Effect.succeed({ check_runs: [] }) as never,
        gitEnv: () => Effect.succeed(ENV),
        stats: () => Effect.succeed({ spent: 0, restCalls: 0, lastRate: { remaining: 5000, resetAt: "2099-01-01T00:00:00Z" } } as never),
      }),
    );
    const layer = makeTrainLayer(cfg("live", { maxBatch: 1 }), ghLayer).pipe(Layer.merge(TestClock.layer()));
    await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        // Cycle 1: initial full scan reads both pages (2 pages) and merges PR 1 (leaving 2 >= maxBatch=1 ready).
        const r1 = yield* t.cycle();
        expect(r1.pushed?.prs).toEqual([1]);
        expect(scanPages).toBe(2);
        // +35 min: still >= maxBatch ready, so scan stays incremental and stops on page 1 (+1 page, not +2).
        yield* TestClock.adjust(Duration.minutes(35));
        const r2 = yield* t.cycle();
        expect(r2.pushed?.prs).toEqual([2]);
        expect(scanPages).toBe(3);
        // +90 min (total 125 min >= 120 min cap): full rescan fires even with ready PRs (+1 incremental page, +2 full pages).
        yield* TestClock.adjust(Duration.minutes(90));
        const r3 = yield* t.cycle();
        expect(r3.pushed?.prs).toEqual([3]);
        expect(scanPages).toBe(6);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("prunes stale refs/pull/* and orphaned scratch refs via update-ref --stdin while keeping active eligible and pushed refs", async () => {
    const base = setup([1, 2]);
    let open = [pull(1), pull(2)];
    const mirrorDir = join(work, "mirror.git");
    const layer = makeTrainLayer(
      cfg("live", { maxBatch: 1, refPruneIntervalMs: 0 }),
      fakeGitHubLayer(() => open),
    ).pipe(Layer.merge(TestClock.layer()));

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-16T12:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        // First cycle pushes PR 1 (now in st.pushed) and leaves PR 2 in st.eligible.
        yield* t.cycle();
        // Seed stale pull head/merge refs and an orphaned scratch ref in mirror.git.
        g(mirrorDir, "update-ref", "refs/pull/991/head", base);
        g(mirrorDir, "update-ref", "refs/pull/992/merge", base);
        g(mirrorDir, "update-ref", "refs/shrincs-train/batch-orphaned", base);
        // Only the batched PR's head is fetched, so PR 2's head object is not in the mirror yet: fetch its ref.
        g(mirrorDir, "fetch", "-q", remote, "+refs/pull/2/head:refs/pull/2/head");
        expect(g(mirrorDir, "rev-parse", "refs/pull/2/head")).toBe(heads.get(2)!);
        // Next cycle runs with PR 2 still open (and PR 1 still in st.pushed, <10s old) -> prunes 991, 992, scratch.
        open = [pull(2)];
        yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );

    const refs = g(mirrorDir, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean);
    expect(refs).not.toContain("refs/pull/991/head");
    expect(refs).not.toContain("refs/pull/992/merge");
    expect(refs).not.toContain("refs/shrincs-train/batch-orphaned");
    expect(refs).toContain("refs/heads/main");
    expect(refs).toContain("refs/pull/1/head");
    expect(refs).toContain("refs/pull/2/head");
  });

  it("runs bounded idle-window git repack (midx + bitmap) and commit-graph write, respecting gcIntervalMs", async () => {
    setup([1]);
    const mirrorDir = join(work, "mirror.git");
    const logs: Record<string, unknown>[] = [];
    const capture = Logger.make(({ message, fiber }) => {
      const msg = Array.isArray(message) ? message.join(" ") : String(message);
      logs.push({ msg, ...fiber.getRef(References.CurrentLogAnnotations) });
    });
    let open = [pull(1)];
    const layer = makeTrainLayer(
      cfg("live", { gcIntervalMs: 6 * 3600_000 }),
      fakeGitHubLayer(() => open),
    ).pipe(Layer.merge(TestClock.layer()), Layer.merge(Logger.layer([capture])));

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-16T12:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        // Busy cycle pushes PR 1 -> does not run idle GC.
        yield* t.cycle();
        expect(logs.filter((l) => l.msg === "train.gc")).toHaveLength(0);

        // Idle cycle -> runs repack + commit-graph once.
        open = [];
        yield* TestClock.adjust(Duration.minutes(1));
        yield* t.cycle();
        expect(logs.filter((l) => l.msg === "train.gc")).toHaveLength(1);

        // Another idle cycle inside gcIntervalMs -> skipped.
        yield* TestClock.adjust(Duration.hours(1));
        yield* t.cycle();
        expect(logs.filter((l) => l.msg === "train.gc")).toHaveLength(1);

        // Idle cycle past gcIntervalMs -> runs again.
        yield* TestClock.adjust(Duration.hours(6));
        yield* t.cycle();
        expect(logs.filter((l) => l.msg === "train.gc")).toHaveLength(2);
      }).pipe(Effect.provide(layer)),
    );

    const packFiles = readdirSync(join(mirrorDir, "objects", "pack"));
    expect(packFiles).toContain("multi-pack-index");
    expect(packFiles.some((f) => f.endsWith(".bitmap"))).toBe(true);
    expect(existsSync(join(mirrorDir, "objects", "info", "commit-graph"))).toBe(true);
  });

  it("runs mirror GC under sustained busy load and prunes unreachable and already-packed loose objects", async () => {
    setup([1, 2, 3]);
    const mirrorDir = join(work, "mirror.git");
    const logs: Record<string, unknown>[] = [];
    const capture = Logger.make(({ message, fiber }) => {
      const msg = Array.isArray(message) ? message.join(" ") : String(message);
      logs.push({ msg, ...fiber.getRef(References.CurrentLogAnnotations) });
    });
    let open = [pull(1)];
    const layer = makeTrainLayer(
      cfg("live", {
        gcIntervalMs: 6 * 3600_000,
        gcPruneExpire: "now",
        prunePackedIntervalMs: 10 * 60_000,
      }),
      fakeGitHubLayer(() => open),
    ).pipe(Layer.merge(TestClock.layer()), Layer.merge(Logger.layer([capture])));

    let orphanSha = "";
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-16T12:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();

        // First busy cycle at t=0: does not delay push with full GC.
        yield* t.cycle();
        expect(logs.filter((l) => l.msg === "train.gc")).toHaveLength(0);

        // Create an unreachable loose blob (like an aborted merge-tree object) and a duplicate loose copy of a packed object.
        orphanSha = execFileSync("git", ["-C", mirrorDir, "hash-object", "-w", "--stdin"], {
          input: "orphan-merge-tree-object\n",
          encoding: "utf8",
        }).trim();
        expect(existsSync(join(mirrorDir, "objects", orphanSha.slice(0, 2), orphanSha.slice(2)))).toBe(true);

        // Busy cycle inside gcIntervalMs: does not run full GC yet.
        open = [pull(2)];
        yield* TestClock.adjust(Duration.hours(1));
        yield* t.cycle();
        expect(logs.filter((l) => l.msg === "train.gc")).toHaveLength(0);
        expect(existsSync(join(mirrorDir, "objects", orphanSha.slice(0, 2), orphanSha.slice(2)))).toBe(true);

        // Sustained busy cycle past gcIntervalMs: full GC runs even without an idle window and prunes the orphan.
        open = [pull(3)];
        yield* TestClock.adjust(Duration.hours(6));
        yield* t.cycle();
        const gcLogs = logs.filter((l) => l.msg === "train.gc");
        expect(gcLogs).toHaveLength(1);
        expect(gcLogs[0]?.idle).toBe(false);
      }).pipe(Effect.provide(layer)),
    );

    expect(existsSync(join(mirrorDir, "objects", orphanSha.slice(0, 2), orphanSha.slice(2)))).toBe(false);
    const counts = execFileSync("git", ["-C", mirrorDir, "count-objects", "-v"], { encoding: "utf8" });
    expect(counts).toMatch(/prune-packable:\s+0/);
    const packFiles = readdirSync(join(mirrorDir, "objects", "pack"));
    expect(packFiles).toContain("multi-pack-index");
    expect(packFiles.some((f) => f.endsWith(".bitmap"))).toBe(true);
    expect(existsSync(join(mirrorDir, "objects", "info", "commit-graph"))).toBe(true);
  });

  it("still writes the multi-pack-index and commit-graph when the repack fails", async () => {
    setup([1]);
    const mirrorDir = join(work, "mirror.git");
    const logs: Record<string, unknown>[] = [];
    const capture = Logger.make(({ message, fiber }) => {
      const msg = Array.isArray(message) ? message.join(" ") : String(message);
      logs.push({ msg, ...fiber.getRef(References.CurrentLogAnnotations) });
    });
    let open = [pull(1)];
    const layer = makeTrainLayer(
      cfg("live", { gcIntervalMs: 6 * 3600_000 }),
      fakeGitHubLayer(() => open),
    ).pipe(Layer.merge(TestClock.layer()), Layer.merge(Logger.layer([capture])));

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-16T12:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        yield* t.cycle();
        // Packs to index, as on a real mirror. Then `repack` refuses this pack.depth; `multi-pack-index write` and
        // `commit-graph write` do not read it.
        g(mirrorDir, "repack", "-q", "-d");
        g(mirrorDir, "config", "pack.depth", "not-a-number");
        open = [];
        yield* TestClock.adjust(Duration.minutes(1));
        yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );

    const failed = logs.filter((l) => l.msg === "train.gc-failed").map((l) => l.step);
    // The bounded consolidation reads the same broken pack.depth, so it may fail too; the indexes must not.
    expect(failed[0]).toBe("repack");
    expect(failed).not.toContain("multi-pack-index");
    expect(failed).not.toContain("commit-graph");
    expect(logs.filter((l) => l.msg === "train.gc").map((l) => l.repacked)).toEqual([false]);
    expect(readdirSync(join(mirrorDir, "objects", "pack"))).toContain("multi-pack-index");
    expect(existsSync(join(mirrorDir, "objects", "info", "commit-graph"))).toBe(true);
    expect(DEFAULT_GC_TIMEOUT_MS).toBe(600_000);
  });

  it("consolidates packs in bounded multi-pack-index steps when the geometric repack fails", async () => {
    setup([1]);
    const mirrorDir = join(work, "mirror.git");
    const logs: Record<string, unknown>[] = [];
    const capture = Logger.make(({ message, fiber }) => {
      const msg = Array.isArray(message) ? message.join(" ") : String(message);
      logs.push({ msg, ...fiber.getRef(References.CurrentLogAnnotations) });
    });
    let open = [pull(1)];
    const layer = makeTrainLayer(
      // Batch size 0 consolidates every pack at once; production batches 2 GB of the smallest packs per run.
      cfg("live", { gcIntervalMs: 6 * 3600_000, midxRepackBatchSize: "0" }),
      fakeGitHubLayer(() => open),
    ).pipe(Layer.merge(TestClock.layer()), Layer.merge(Logger.layer([capture])));

    let packsBefore = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-16T12:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        yield* t.cycle();
        // Many small packs, as fetches leave them. `git repack` reads `repack.writeBitmaps` and refuses the bad value;
        // the `multi-pack-index` steps and `commit-graph` do not read it.
        for (let i = 0; i < 6; i++) {
          const sha = execFileSync("git", ["-C", mirrorDir, "hash-object", "-w", "--stdin"], { input: `extra-${i}\n`, encoding: "utf8" }).trim();
          execFileSync("git", ["-C", mirrorDir, "pack-objects", "-q", join(mirrorDir, "objects", "pack", "pack")], { input: `${sha}\n` });
        }
        g(mirrorDir, "multi-pack-index", "write");
        packsBefore = readdirSync(join(mirrorDir, "objects", "pack")).filter((f) => f.endsWith(".pack")).length;
        g(mirrorDir, "config", "repack.writeBitmaps", "not-a-bool");
        open = [];
        yield* TestClock.adjust(Duration.minutes(1));
        yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );

    const failed = logs.filter((l) => l.msg === "train.gc-failed").map((l) => l.step);
    expect(failed).toEqual(["repack"]);
    const packsAfter = readdirSync(join(mirrorDir, "objects", "pack")).filter((f) => f.endsWith(".pack")).length;
    expect(packsBefore).toBeGreaterThan(2);
    expect(packsAfter).toBeLessThan(packsBefore);
    expect(existsSync(join(mirrorDir, "objects", "info", "commit-graph"))).toBe(true);
  });

  const gcAfterManyPacks = async (opts: { maxPacks?: number; staleLock?: boolean; badRepack?: boolean }) => {
    setup([1]);
    const mirrorDir = join(work, "mirror.git");
    const packDir = join(mirrorDir, "objects", "pack");
    const logs: Record<string, unknown>[] = [];
    const capture = Logger.make(({ message, fiber }) => {
      const msg = Array.isArray(message) ? message.join(" ") : String(message);
      logs.push({ msg, ...fiber.getRef(References.CurrentLogAnnotations) });
    });
    let open = [pull(1)];
    const layer = makeTrainLayer(
      cfg("live", {
        gcIntervalMs: 6 * 3600_000,
        midxRepackBatchSize: "0",
        ...(opts.maxPacks !== undefined ? { geometricRepackMaxPacks: opts.maxPacks } : {}),
      }),
      fakeGitHubLayer(() => open),
    ).pipe(Layer.merge(TestClock.layer()), Layer.merge(Logger.layer([capture])));
    let packsBefore = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-16T12:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        yield* t.cycle();
        for (let i = 0; i < 6; i++) {
          const sha = execFileSync("git", ["-C", mirrorDir, "hash-object", "-w", "--stdin"], { input: `many-${i}\n`, encoding: "utf8" }).trim();
          execFileSync("git", ["-C", mirrorDir, "pack-objects", "-q", join(packDir, "pack")], { input: `${sha}\n` });
        }
        g(mirrorDir, "multi-pack-index", "write");
        packsBefore = readdirSync(packDir).filter((f) => f.endsWith(".pack")).length;
        // `git repack` reads repack.writeBitmaps and refuses this value; the multi-pack-index steps do not.
        if (opts.badRepack) g(mirrorDir, "config", "repack.writeBitmaps", "not-a-bool");
        if (opts.staleLock) writeFileSync(join(packDir, "multi-pack-index.lock"), "");
        open = [];
        yield* TestClock.adjust(Duration.minutes(1));
        yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    const packsAfter = readdirSync(packDir).filter((f) => f.endsWith(".pack")).length;
    return { logs, packsBefore, packsAfter, failed: logs.filter((l) => l.msg === "train.gc-failed").map((l) => l.step) };
  };

  it("clears the multi-pack-index.lock a killed repack left behind before the bounded steps (2026-12-26)", async () => {
    const { failed, packsBefore, packsAfter } = await gcAfterManyPacks({ staleLock: true, badRepack: true });
    expect(failed).toEqual(["repack"]);
    expect(packsAfter).toBeLessThan(packsBefore);
  });

  it("skips the geometric repack above the pack limit and consolidates in bounded steps (2026-12-26)", async () => {
    const { logs, failed, packsBefore, packsAfter } = await gcAfterManyPacks({ maxPacks: 2, badRepack: true });
    // The repack would fail on repack.writeBitmaps; skipped, nothing fails.
    expect(failed).toEqual([]);
    expect(logs.find((l) => l.msg === "train.gc-repack-skipped")).toMatchObject({ max: 2 });
    expect(packsBefore).toBeGreaterThan(2);
    expect(packsAfter).toBeLessThan(packsBefore);
    expect(GEOMETRIC_REPACK_MAX_PACKS).toBe(200);
  });

  it("gives a fetch into an empty mirror the long initial timeout, and later fetches git's default (2026-12-25)", async () => {
    setup([1, 2]);
    const config = cfg("live", { maxBatch: 1 });
    const fetchTimeouts: (number | undefined)[] = [];
    const recordingGit = Layer.sync(TrainGit.Service, () => {
      const real = TrainGit.make(config.mirrorDir);
      return {
        ...real,
        run: (args: readonly string[], opts?: Parameters<typeof real.run>[1]) => {
          if (args[0] === "fetch") fetchTimeouts.push(opts?.timeoutMs);
          return real.run(args, opts);
        },
      };
    });
    const layer = Train.layer.pipe(
      Layer.provide(Layer.mergeAll(
        Layer.succeed(TrainConfigService, config),
        recordingGit,
        fakeGitHubLayer(() => [pull(1), pull(2)]),
        passLayer,
        sinkLayer,
        allGreenLayer,
      )),
    );
    const [r1, r2] = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const r1 = yield* t.cycle();
        const before = fetchTimeouts.length;
        const r2 = yield* t.cycle();
        return [r1, { ...r2, later: fetchTimeouts.slice(before) }] as const;
      }).pipe(Effect.provide(layer)),
    );
    expect(r1.pushed?.prs).toEqual([1]);
    // The first cycle's fetch fills the empty mirror.
    expect(fetchTimeouts[0]).toBe(90 * 60_000);
    expect(INITIAL_FETCH_TIMEOUT_MS).toBe(90 * 60_000);
    // Once main is there, fetches are incremental and keep the default.
    expect(r2.pushed?.prs).toEqual([2]);
    expect(r2.later.length).toBeGreaterThan(0);
    expect(r2.later.every((t) => t === undefined)).toBe(true);
  });

  it("fetches PR heads in groups, and keeps the finished groups when a later one fails (2026-12-30)", async () => {
    setup([1, 2, 3, 4, 5]);
    const config = cfg("live", { fetchGroupSize: 2 });
    const fetched: string[][] = [];
    let failOn: string | undefined = "refs/pull/5/head";
    const flakyGit = Layer.sync(TrainGit.Service, () => {
      const real = TrainGit.make(config.mirrorDir);
      return {
        ...real,
        run: (args: readonly string[], opts?: Parameters<typeof real.run>[1]) => {
          if (args[0] !== "fetch") return real.run(args, opts);
          const refs = args.filter((a) => a.startsWith("+")).map((a) => a.slice(1).split(":")[0]!);
          fetched.push(refs);
          return failOn !== undefined && refs.includes(failOn)
            ? Effect.fail(new TrainGit.GitCommandError({ command: "fetch", code: 1, stderr: "fatal: the remote end hung up unexpectedly" }))
            : real.run(args, opts);
        },
      };
    });
    const layer = Train.layer.pipe(
      Layer.provide(Layer.mergeAll(
        Layer.succeed(TrainConfigService, config),
        flakyGit,
        fakeGitHubLayer(() => [1, 2, 3, 4, 5].map((n) => pull(n))),
        passLayer,
        sinkLayer,
        allGreenLayer,
      )),
    );
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const first = yield* Effect.exit(t.cycle());
        const kept = g(config.mirrorDir, "for-each-ref", "--format=%(refname)", "refs/pull").trim().split("\n");
        const before = fetched.length;
        failOn = undefined;
        const second = yield* t.cycle();
        return { first, kept, firstFetches: fetched.slice(0, before), second };
      }).pipe(Effect.provide(layer)),
    );
    expect(result.first._tag).toBe("Failure");
    expect(result.firstFetches).toEqual([
      ["refs/heads/main", "refs/pull/1/head", "refs/pull/2/head"],
      ["refs/pull/3/head", "refs/pull/4/head"],
      ["refs/pull/5/head"],
    ]);
    expect(result.kept).toEqual([1, 2, 3, 4].map((n) => `refs/pull/${n}/head`));
    expect([...(result.second.pushed?.prs ?? [])].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(FETCH_GROUP_SIZE).toBe(40);
  });

  it("merges the other PRs when a small fetch times out, and retries the skipped one after its two minutes (2027-01-02)", async () => {
    setup([1, 2, 3, 4, 5]);
    const config = cfg("live", { fetchGroupSize: 2 });
    const fetched: string[][] = [];
    let failOn: string | undefined = "refs/pull/5/head";
    const flakyGit = Layer.sync(TrainGit.Service, () => {
      const real = TrainGit.make(config.mirrorDir);
      return {
        ...real,
        run: (args: readonly string[], opts?: Parameters<typeof real.run>[1]) => {
          if (args[0] !== "fetch") return real.run(args, opts);
          const refs = args.filter((a) => a.startsWith("+")).map((a) => a.slice(1).split(":")[0]!);
          fetched.push(refs);
          return failOn !== undefined && refs.includes(failOn)
            ? Effect.fail(new TrainGit.GitCommandError({ command: "fetch", code: 1, stderr: "killed by SIGKILL after the 180 s timeout" }))
            : real.run(args, opts);
        },
      };
    });
    const layer = Train.layer.pipe(
      Layer.provide(Layer.mergeAll(
        Layer.succeed(TrainConfigService, config),
        flakyGit,
        fakeGitHubLayer(() => [1, 2, 3, 4, 5].map((n) => pull(n))),
        passLayer,
        sinkLayer,
        allGreenLayer,
      )),
    );
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const first = yield* t.cycle();
        const kept = g(config.mirrorDir, "for-each-ref", "--format=%(refname)", "refs/pull").trim().split("\n");
        const before = fetched.length;
        failOn = undefined;
        yield* TestClock.adjust(Duration.minutes(3));
        const second = yield* t.cycle();
        return { first, kept, firstFetches: fetched.slice(0, before), second };
      }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
    );
    expect([...(result.first.pushed?.prs ?? [])].sort()).toEqual([1, 2, 3, 4]);
    expect(result.firstFetches).toEqual([
      ["refs/heads/main", "refs/pull/1/head", "refs/pull/2/head"],
      ["refs/pull/3/head", "refs/pull/4/head"],
      ["refs/pull/5/head"],
    ]);
    expect(result.kept).not.toContain("refs/pull/5/head");
    expect(result.second.pushed?.prs).toEqual([5]);
  });

  it("fails the cycle once more than MAX_SKIPPED_FETCHES fetches time out (2027-01-02)", async () => {
    setup([1, 2, 3, 4, 5]);
    const config = cfg("live", { fetchGroupSize: 1 });
    const fetched: string[][] = [];
    let down = true;
    const flakyGit = Layer.sync(TrainGit.Service, () => {
      const real = TrainGit.make(config.mirrorDir);
      return {
        ...real,
        run: (args: readonly string[], opts?: Parameters<typeof real.run>[1]) => {
          if (args[0] !== "fetch") return real.run(args, opts);
          const refs = args.filter((a) => a.startsWith("+")).map((a) => a.slice(1).split(":")[0]!);
          fetched.push(refs);
          return down && refs.some((r) => r.startsWith("refs/pull/"))
            ? Effect.fail(new TrainGit.GitCommandError({ command: "fetch", code: 1, stderr: "killed by SIGKILL after the 180 s timeout" }))
            : real.run(args, opts);
        },
      };
    });
    const layer = Train.layer.pipe(
      Layer.provide(Layer.mergeAll(
        Layer.succeed(TrainConfigService, config),
        flakyGit,
        fakeGitHubLayer(() => [1, 2, 3, 4, 5].map((n) => pull(n))),
        passLayer,
        sinkLayer,
        allGreenLayer,
      )),
    );
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const first = yield* Effect.exit(t.cycle());
        const kept = g(config.mirrorDir, "for-each-ref", "--format=%(refname)", "refs/pull").trim().split("\n");
        const before = fetched.length;
        down = false;
        const second = yield* t.cycle();
        return { first, kept, firstFetches: fetched.slice(0, before), second };
      }).pipe(Effect.provide(layer)),
    );
    expect(result.first._tag).toBe("Failure");
    // The base is fetched alone after the first group fails with it, and the fourth group's timeout ends the cycle.
    expect(result.firstFetches).toEqual([
      ["refs/heads/main", "refs/pull/1/head"], ["refs/heads/main"], ["refs/pull/2/head"], ["refs/pull/3/head"], ["refs/pull/4/head"],
    ]);
    expect(MAX_SKIPPED_FETCHES).toBe(3);
    expect([...(result.second.pushed?.prs ?? [])].sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it("fetches PR-head groups concurrently and the commit-graph group last, alone", async () => {
    setup([1, 2, 3, 4, 5, 6, 7]);
    const config = cfg("live", { fetchGroupSize: 2, fetchConcurrency: 3 });
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const slowGit = Layer.sync(TrainGit.Service, () => {
      const real = TrainGit.make(config.mirrorDir);
      return {
        ...real,
        run: (args: readonly string[], opts?: Parameters<typeof real.run>[1]) => {
          if (args[0] !== "fetch" || !args.some((a) => a.startsWith("+refs/pull/"))) return real.run(args, opts);
          const label = args.filter((a) => a.startsWith("+refs/pull/")).map((a) => a.split("/")[2]).join(",");
          return Effect.gen(function* () {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            events.push(`start ${label}${args.includes("--write-commit-graph") ? " graph" : ""}`);
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 50)));
            const out = yield* real.run(args, opts);
            events.push(`end ${label}`);
            inFlight--;
            return out;
          });
        },
      };
    });
    const layer = Train.layer.pipe(
      Layer.provide(Layer.mergeAll(
        Layer.succeed(TrainConfigService, config),
        slowGit,
        fakeGitHubLayer(() => [1, 2, 3, 4, 5, 6, 7].map((n) => pull(n))),
        passLayer,
        sinkLayer,
        allGreenLayer,
      )),
    );
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        events.length = 0;
        maxInFlight = 0;
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect([...(r.pushed?.prs ?? [])].sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    // Groups 1-2, 3-4 and 5-6 overlap; group 7 writes the commit-graph and starts only after all three ended.
    expect(maxInFlight).toBe(3);
    const lastStart = events.indexOf("start 7 graph");
    expect(lastStart).toBeGreaterThan(-1);
    for (const g of ["1,2", "3,4", "5,6"]) expect(events.indexOf(`end ${g}`)).toBeLessThan(lastStart);
    expect(events.filter((e) => e.endsWith("graph"))).toEqual(["start 7 graph"]);
    expect(FETCH_CONCURRENCY).toBe(3);
  });

  it("repairs a damaged mirror when a fetch fails on it, and leaves other fetch failures alone (2026-12-25)", async () => {
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = join(root, `fake-git-${n}`);
    mkdirSync(bin, { recursive: true });
    // Stands in for the damage git reports: a fetch fails while the marker file is in the mirror.
    writeFileSync(join(bin, "git"), [
      "#!/bin/sh",
      'for a in "$@"; do [ "$a" = fetch ] || continue',
      '  [ -f "$FAKE_MIRROR/objects/info/commit-graph" ] && { echo "error: commit e003608b64e25e8ab0e2f9729faa515155edfb00 exists in commit-graph but not in the object database" >&2; exit 128; }',
      '  [ -f "$FAKE_MIRROR/objects/info/lost-objects" ] && { echo "fatal: bad object refs/pull/1/head" >&2; exit 128; }',
      '  [ -f "$FAKE_MIRROR/objects/info/unreadable" ] && { echo "error: Could not read 322d96bd8ce37242f9dc341eb3395aad74adbcd7" >&2; echo "error: Could not read e402017234484f50097e804258f22b61e95aceea" >&2; exit 128; }',
      '  [ -f "$FAKE_MIRROR/objects/info/offline" ] && { echo "fatal: unable to access \'https://github.com/o/r.git/\': Could not resolve host: github.com" >&2; exit 128; }',
      '  [ -f "$FAKE_MIRROR/objects/info/disk-full" ] && { echo "fatal: write error: No space left on device fatal: fetch-pack: invalid index-pack output" >&2; exit 128; }',
      "done",
      `exec ${realGit} "$@"`,
      "",
    ].join("\n"));
    chmodSync(join(bin, "git"), 0o755);
    const saved = { PATH: process.env.PATH, FAKE_MIRROR: process.env.FAKE_MIRROR };

    const run = async (damage: string[]) => {
      setup([1]);
      const mirrorDir = join(work, "mirror.git");
      process.env.PATH = `${bin}:${saved.PATH}`;
      process.env.FAKE_MIRROR = mirrorDir;
      const logs: Record<string, unknown>[] = [];
      const capture = Logger.make(({ message, fiber }) => {
        const msg = Array.isArray(message) ? message.join(" ") : String(message);
        logs.push({ msg, ...fiber.getRef(References.CurrentLogAnnotations) });
      });
      const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1)])).pipe(Layer.merge(Logger.layer([capture])));
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const t = yield* Train.Service;
          yield* t.ensureMirror();
          for (const f of damage) writeFileSync(join(mirrorDir, "objects", "info", f), "x");
          return yield* t.cycle();
        }).pipe(Effect.provide(layer)),
      );
      return { exit, mirrorDir, steps: logs.filter((l) => l.msg === "train.mirror-repair").map((l) => l.step) };
    };

    try {
      // Only the commit-graph names lost commits: dropping it is enough.
      const a = await run(["commit-graph"]);
      expect(Exit.isSuccess(a.exit) && a.exit.value.pushed?.prs).toEqual([1]);
      expect(a.steps).toEqual(["drop-indexes"]);
      expect(existsSync(join(a.mirrorDir, "objects", "info", "commit-graph"))).toBe(false);

      // Objects are gone too: the mirror starts over and the cycle still merges.
      const b = await run(["commit-graph", "lost-objects"]);
      expect(Exit.isSuccess(b.exit) && b.exit.value.pushed?.prs).toEqual([1]);
      expect(b.steps).toEqual(["drop-indexes", "recreate"]);
      expect(existsSync(join(b.mirrorDir, "objects", "info", "lost-objects"))).toBe(false);

      // What production printed once the commit-graph was dropped (2026-12-25 14:30Z): recreate as well.
      const b2 = await run(["commit-graph", "unreadable"]);
      expect(Exit.isSuccess(b2.exit) && b2.exit.value.pushed?.prs).toEqual([1]);
      expect(b2.steps).toEqual(["drop-indexes", "recreate"]);

      // GitHub unreachable is not damage: no repair, and the mirror is kept.
      const c = await run(["offline"]);
      expect(Exit.isFailure(c.exit)).toBe(true);
      expect(c.steps).toEqual([]);
      expect(existsSync(join(c.mirrorDir, "objects", "info", "offline"))).toBe(true);

      // Nor is a full disk, although git's message names the pack: the mirror is kept for the temp-pack sweep.
      const d = await run(["disk-full"]);
      expect(Exit.isFailure(d.exit)).toBe(true);
      expect(d.steps).toEqual([]);
      expect(existsSync(join(d.mirrorDir, "HEAD"))).toBe(true);
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.FAKE_MIRROR === undefined) delete process.env.FAKE_MIRROR;
      else process.env.FAKE_MIRROR = saved.FAKE_MIRROR;
    }
  });

  it("removes stale temporary packs at startup and keeps fresh ones", async () => {
    setup([1]);
    const mirrorDir = join(work, "mirror.git");
    const logs: Record<string, unknown>[] = [];
    const capture = Logger.make(({ message, fiber }) => {
      const msg = Array.isArray(message) ? message.join(" ") : String(message);
      logs.push({ msg, ...fiber.getRef(References.CurrentLogAnnotations) });
    });
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [])).pipe(
      Layer.merge(TestClock.layer()),
      Layer.merge(Logger.layer([capture])),
    );
    const packDir = join(mirrorDir, "objects", "pack");
    const old = (Date.now() - 2 * STALE_TEMP_PACK_AGE_MS) / 1000;

    await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        // Left behind by fetches killed at their timeout, and one still being written.
        writeFileSync(join(packDir, "tmp_pack_stale1"), "x".repeat(1000));
        writeFileSync(join(packDir, ".tmp-123-pack-stale2.pack"), "x");
        writeFileSync(join(mirrorDir, "objects", "tmp_obj_stale3"), "x");
        writeFileSync(join(packDir, "tmp_pack_fresh"), "x");
        for (const f of [join(packDir, "tmp_pack_stale1"), join(packDir, ".tmp-123-pack-stale2.pack"), join(mirrorDir, "objects", "tmp_obj_stale3")]) {
          utimesSync(f, old, old);
        }
        // The next start sweeps them.
        yield* t.ensureMirror();
      }).pipe(Effect.provide(layer)),
    );

    const left = readdirSync(packDir);
    expect(left).not.toContain("tmp_pack_stale1");
    expect(left).not.toContain(".tmp-123-pack-stale2.pack");
    expect(existsSync(join(mirrorDir, "objects", "tmp_obj_stale3"))).toBe(false);
    expect(left).toContain("tmp_pack_fresh");
    const removed = logs.filter((l) => l.msg === "train.temp-packs-removed");
    expect(removed).toHaveLength(1);
    expect(removed[0]?.files).toBe(3);
    // Real git state is untouched.
    expect(existsSync(join(mirrorDir, "HEAD"))).toBe(true);
  });

  it("memoizes (pr, head_sha) verdicts within a cycle across rebuilds without caching unavailable results", async () => {
    const calls: { number: number; head_sha: string }[][] = [];
    let attempt = 0;
    const memo = createCycleVerdictMemo({
      evaluate: (prs) =>
        Effect.sync(() => {
          attempt++;
          calls.push([...prs]);
          const out = new Map<number, VerdictDecision>();
          for (const p of prs) {
            if (p.number === 1) out.set(1, { conclusion: "success", reasons: ["ok"] });
            else if (p.number === 2) out.set(2, { conclusion: "failure", reasons: ["lease-expired"] });
            else if (p.number === 3) {
              out.set(3, attempt === 1 ? { conclusion: "unavailable", reasons: ["throttled"] } : { conclusion: "success", reasons: ["ok"] });
            }
          }
          return out;
        }),
    });

    const sha1 = "a".repeat(40);
    const sha2 = "b".repeat(40);
    const sha3 = "c".repeat(40);
    const sha1New = "d".repeat(40);

    const r1 = await Effect.runPromise(memo.evaluate([{ number: 1, head_sha: sha1 }, { number: 2, head_sha: sha2 }, { number: 3, head_sha: sha3 }], "b1"));
    expect(r1.get(1)?.conclusion).toBe("success");
    expect(r1.get(2)?.conclusion).toBe("failure");
    expect(r1.get(3)?.conclusion).toBe("unavailable");

    // Re-evaluating unchanged (1, sha1) and (2, sha2) hits cache; (3, sha3) was unavailable so it is retried; (1, sha1New) has a new SHA.
    const r2 = await Effect.runPromise(memo.evaluate([{ number: 1, head_sha: sha1 }, { number: 2, head_sha: sha2 }, { number: 3, head_sha: sha3 }], "b2"));
    expect(r2.get(1)?.conclusion).toBe("success");
    expect(r2.get(3)?.conclusion).toBe("success");
    expect(calls).toEqual([
      [{ number: 1, head_sha: sha1 }, { number: 2, head_sha: sha2 }, { number: 3, head_sha: sha3 }],
      [{ number: 3, head_sha: sha3 }],
    ]);

    const r3 = await Effect.runPromise(memo.evaluate([{ number: 1, head_sha: sha1New }, { number: 3, head_sha: sha3 }], "b3"));
    expect(r3.get(1)?.conclusion).toBe("success");
    expect(r3.get(3)?.conclusion).toBe("success");
    expect(calls[2]).toEqual([{ number: 1, head_sha: sha1New }]);
  });

  it("post-verdict rebuild that loses another PR to a head move reuses memoized verdicts and still pushes survivors", async () => {
    setup([1, 2, 3]);
    const asked: number[][] = [];
    const verdictLayer = Layer.succeed(
      VerdictProvider,
      VerdictProvider.of({
        evaluate: (prs) =>
          Effect.sync(() => {
            asked.push(prs.map((p) => p.number));
            return new Map<number, VerdictDecision>(
              prs.map((p) => [
                p.number,
                p.number === 2
                  ? { conclusion: "failure", reasons: ["lease-invalid"] }
                  : { conclusion: "success", reasons: ["ok"] },
              ]),
            );
          }),
      }),
    );
    let checkCalls = 0;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: () => Effect.sync(() => {
          checkCalls++;
          return passOutcome;
        }),
      }),
    );
    // PR 3 moves head right after the post-verdict rebuild (2nd check run).
    const ghLayer = fakeGitHubLayer(() => [
      pull(1),
      pull(2),
      checkCalls >= 2 ? pull(3, { headRefOid: "e".repeat(40) }) : pull(3),
    ]);
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(
        // Exercise the post-verdict rebuild + head-move path rather than pre-build prefetch filtering.
        Effect.provide(makeTrainLayer(cfg("live", { verdictPrefetch: false }), ghLayer, { checks: checksLayer, verdict: verdictLayer })),
      ),
    );
    expect(r.pushed?.prs).toEqual([1]);
    // Verdict provider was called once for [1, 2, 3]; survivor PR 1 hit the intra-cycle memo after PR 3 moved!
    expect(asked).toEqual([[1, 2, 3]]);
  });

  it("sweeps externally closed PRs out of in-memory maps on completed full scans", async () => {
    setup([1]);
    let open = [pull(1)];
    const layer = makeTrainLayer(
      cfg("dry-run"),
      fakeGitHubLayer(() => open),
    ).pipe(Layer.merge(TestClock.layer()));

    const { beforeHead, afterHead, afterEligible } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-16T12:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        yield* t.cycle();
        const beforeHead = yield* t.numberForHead(heads.get(1)!);
        // PR 1 closes externally; advance past the 30-minute full-scan window.
        open = [];
        yield* TestClock.adjust(Duration.minutes(31));
        yield* t.cycle();
        const afterHead = yield* t.numberForHead(heads.get(1)!);
        const afterEligible = yield* t.eligibleCount();
        return { beforeHead, afterHead, afterEligible };
      }).pipe(Effect.provide(layer)),
    );

    expect(Option.getOrUndefined(beforeHead)).toBe(1);
    expect(Option.isNone(afterHead)).toBe(true);
    expect(afterEligible).toBe(0);
  });

  /** Open PRs one per page, newest first, with index cursors; records the cursor of every page read. */
  const pagedGitHub = (open: () => GqlPull[], reads: (string | null)[]) =>
    Layer.succeed(
      TrainGitHub.Service,
      TrainGitHub.Service.of({
        graphql: ((q: string, vars?: Record<string, unknown>) => {
          if (q.includes("mergeQueue")) return Effect.succeed({ repository: { mergeQueue: { entries: { totalCount: 0, nodes: [] } } } });
          const list = [...open()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          if (q.includes("pullRequests(")) {
            const after = (vars?.after as string | null | undefined) ?? null;
            reads.push(after);
            const at = after ? Number(after) : 0;
            return Effect.succeed({
              repository: { pullRequests: { nodes: list.slice(at, at + 1), pageInfo: { hasNextPage: at + 1 < list.length, endCursor: String(at + 1) } } },
            });
          }
          const repoObj: Record<string, GqlPull | null> = {};
          for (const p of list) repoObj[`p${p.number}`] = p;
          return Effect.succeed({ repository: repoObj });
        }) as never,
        rest: () => Effect.succeed({ check_runs: [] }) as never,
        gitEnv: () => Effect.succeed(ENV),
        stats: () => Effect.succeed({ spent: 0, restCalls: 0, lastRate: { remaining: 5000, resetAt: "2099-01-01T00:00:00Z" } } as never),
      }),
    );

  it("completes full backlog discovery on cold start (oldest PRs merged first), then reads periodic full scans a slice per cycle (2026-12-24, #259572)", async () => {
    setup([1, 2, 3, 4, 5]);
    let open = [1, 2, 3, 4, 5].map((n) => pull(n, { updatedAt: `2026-12-24T10:00:0${n}Z` }));
    const reads: (string | null)[] = [];
    const layer = makeTrainLayer(cfg("live", { maxBatch: 1, fullScanPagesPerCycle: 2 }), pagedGitHub(() => open, reads)).pipe(
      Layer.merge(TestClock.layer()),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-24T10:01:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        // Cold start (#259572): reads all 5 pages (newest-updated first) before selecting the first batch, then merges oldest PR 1 first.
        const r1 = yield* t.cycle();
        expect(reads).toEqual([null, "1", "2", "3", "4"]);
        expect(r1.pushed?.prs).toEqual([1]);
        open = open.filter((p) => p.number !== 1);

        // Once bootstrapped (lastFullScan > 0), periodic full scans at +121m read `fullScanPagesPerCycle` (2) pages/cycle and batch between slices.
        reads.length = 0;
        yield* TestClock.adjust(Duration.minutes(121));
        const r2 = yield* t.cycle();
        expect(reads).toEqual([null, "1", null, "1"]);
        expect(r2.pushed?.prs).toEqual([2]);
        open = open.filter((p) => p.number !== 2);
        reads.length = 0;
        yield* TestClock.adjust(Duration.minutes(1));
        const r3 = yield* t.cycle();
        expect(reads).toEqual([null, "1", "2"]);
        expect(r3.pushed?.prs).toEqual([3]);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("sweeps a PR closed during a sliced full scan only when the pass completes, and keeps PRs read by incremental scans", async () => {
    setup([1, 2, 3, 4]);
    let open = [1, 2, 3].map((n) => pull(n, { updatedAt: `2026-12-24T10:00:0${n}Z` }));
    const reads: (string | null)[] = [];
    const layer = makeTrainLayer(cfg("dry-run", { fullScanPagesPerCycle: 1 }), pagedGitHub(() => open, reads)).pipe(
      Layer.merge(TestClock.layer()),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-24T10:01:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        // The first pass reads PRs 3, 2 and 1 over three cycles.
        for (let i = 0; i < 3; i++) yield* t.cycle();
        expect(yield* t.eligibleCount()).toBe(3);
        // 31 minutes later a second pass begins with PR 3.
        yield* TestClock.adjust(Duration.minutes(31));
        yield* t.cycle();
        // PR 1 closes, and PR 4 opens at the top, where only the incremental scans read it.
        open = [pull(4, { updatedAt: "2026-12-24T10:40:00Z" }), ...open.filter((p) => p.number !== 1)];
        yield* t.cycle();
        expect(Option.getOrUndefined(yield* t.numberForHead(heads.get(1)!))).toBe(1);
        // The pass completes: PR 1 is swept, PR 4 stays.
        for (let i = 0; i < 3; i++) yield* t.cycle();
        expect(Option.isNone(yield* t.numberForHead(heads.get(1)!))).toBe(true);
        expect(Option.getOrUndefined(yield* t.numberForHead(heads.get(4)!))).toBe(4);
        expect(yield* t.eligibleCount()).toBe(3);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("selectWaitingRefresh rotates past >500 waiting PRs, handles wrap-around, removed cursor PR, and <500 entries (#72840)", () => {
    expect(WAITING_REFRESH_LIMIT).toBe(500);
    const ids751 = Array.from({ length: 751 }, (_, i) => i + 1);
    const pass1 = selectWaitingRefresh(ids751, 0);
    expect(pass1).toHaveLength(500);
    expect(pass1[0]).toBe(1);
    expect(pass1[499]).toBe(500);

    // Pass 2 starts strictly above 500 and wraps once without duplicates, reaching 501..751.
    const pass2 = selectWaitingRefresh(ids751, pass1[pass1.length - 1]!);
    expect(pass2).toHaveLength(500);
    expect(new Set(pass2).size).toBe(500);
    expect(pass2.slice(0, 251)).toEqual(Array.from({ length: 251 }, (_, i) => 501 + i));
    expect(pass2.slice(251)).toEqual(Array.from({ length: 249 }, (_, i) => 1 + i));

    // Removed cursor PR (500 closed/eligible): next pass still starts at 501 and wraps without skipping.
    const without500 = ids751.filter((x) => x !== 500);
    const afterRemoved = selectWaitingRefresh(without500, 500);
    expect(afterRemoved).toHaveLength(500);
    expect(afterRemoved[0]).toBe(501);
    expect(afterRemoved[250]).toBe(751);
    expect(afterRemoved[251]).toBe(1);
    expect(afterRemoved[499]).toBe(249);
    expect(new Set(afterRemoved).size).toBe(500);

    // Fewer than 500 entries: returns all once without duplicates, wrapping past a cursor at or above max.
    expect(selectWaitingRefresh([10, 20, 30], 0)).toEqual([10, 20, 30]);
    expect(selectWaitingRefresh([10, 20, 30], 20)).toEqual([30, 10, 20]);
    expect(selectWaitingRefresh([10, 20, 30], 30)).toEqual([10, 20, 30]);
    expect(selectWaitingRefresh([10, 20, 30], 999)).toEqual([10, 20, 30]);
    expect(selectWaitingRefresh([], 50)).toEqual([]);
  });

  it("catchUp waiting refresh advances its cursor across passes to reach PR #501 and tracks per-PR checkedAtMs (#72840, #100431)", async () => {
    setup([501]);
    const head501 = heads.get(501)!;
    const makeWaitingPull = (num: number, green = false): GqlPull => {
      const oid = num === 501 ? head501 : String(num).padStart(40, "a");
      return {
        number: num,
        id: `PR_${num}`,
        isDraft: false,
        headRefName: `t/TASK-${num}/1`,
        headRefOid: oid,
        baseRefName: "main",
        isCrossRepository: true,
        mergeable: "MERGEABLE",
        changedFiles: 1,
        isInMergeQueue: false,
        title: `PR ${num}`,
        updatedAt: "2026-12-17T10:00:00Z",
        labels: { nodes: [] },
        files: null,
        commits: {
          nodes: [{
            commit: {
              oid,
              checkSuites: {
                nodes: green
                  ? [
                    { app: { slug: "shrincs-review-bot" }, checkRuns: { nodes: [{ databaseId: num * 10, name: "shrincs-gate", status: "COMPLETED", conclusion: "SUCCESS", externalId: `pr:${num}`, completedAt: "2026-12-17T10:01:00Z" }] } },
                    { app: { slug: "github-actions" }, checkRuns: { nodes: [{ databaseId: num * 10 + 1, name: "record-pr", status: "COMPLETED", conclusion: "SUCCESS", externalId: null, completedAt: null }] } },
                  ]
                  : [],
              },
            },
          }],
        },
      };
    };

    // A newer draft PR sets scanCheckpoint to 10:05Z so Cycle 2's incremental scan stops before the 501 older PRs.
    const anchorDraft: GqlPull = {
      ...makeWaitingPull(999, false),
      isDraft: true,
      updatedAt: "2026-12-17T10:05:00Z",
    };

    let pr501Green = false;
    const refreshedBatches: number[][] = [];
    const currentPulls = () => [anchorDraft, ...Array.from({ length: 501 }, (_, i) => makeWaitingPull(i + 1, i + 1 === 501 && pr501Green))];
    const ghLayer = Layer.succeed(
      TrainGitHub.Service,
      TrainGitHub.Service.of({
        graphql: <T>(query: string) =>
          Effect.sync(() => {
            if (query.includes("mergeQueue")) {
              return { repository: { mergeQueue: { entries: { totalCount: 0, nodes: [] } } } } as T;
            }
            if (query.includes("pullRequests(states: OPEN")) {
              return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes: currentPulls() } } } as T;
            }
            const asked = [...query.matchAll(/p(\d+): pullRequest/g)].map((m) => Number(m[1]));
            refreshedBatches.push(asked);
            const all = new Map(currentPulls().map((p) => [p.number, p]));
            const repo: Record<string, GqlPull> = {};
            for (const num of asked) {
              const found = all.get(num);
              if (found) repo[`p${num}`] = { ...found, state: "OPEN" };
            }
            return { repository: repo } as T;
          }),
        rest: () => Effect.die("unexpected rest"),
        gitEnv: () => Effect.succeed({}),
        stats: () => Effect.succeed({ spent: 0, lastRate: undefined, rateLimitWaits: 0, restCalls: 0 }),
      }),
    );

    const t0 = Date.parse("2026-12-17T12:00:00Z");
    const layer = makeTrainLayer(cfg("dry-run"), ghLayer).pipe(Layer.merge(TestClock.layer()));

    const out = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(t0);
        const t = yield* Train.Service;
        yield* t.ensureMirror();

        // Cycle 1 at t0: full scan + waiting refresh pass 1 refreshes PRs 1..500 (cursor -> 500).
        const r1 = yield* t.cycle();
        const afterPass1 = new Map(yield* t.verdicts());

        // PR 501 gets green checks without its updatedAt changing; advance 6 min (before 30-min full scan).
        pr501Green = true;
        yield* TestClock.adjust(Duration.minutes(6));
        // Cycle 2 at t0+6m: waiting refresh pass 2 starts at 501 and wraps to 1..499, picking up PR 501!
        const r2 = yield* t.cycle();
        const afterPass2 = new Map(yield* t.verdicts());

        return { r1, r2, afterPass1, afterPass2 };
      }).pipe(Effect.provide(layer)),
    );

    expect(out.r1.candidates).toBe(0);
    expect(out.r2.pushed?.prs).toEqual([501]);
    // Pass 1 refreshed 1..500 (20 chunks of 25); pass 2 refreshed 501 + 1..499 (and verify refresh of 501).
    const pass1Nums = refreshedBatches.slice(0, 20).flat();
    expect(pass1Nums).toHaveLength(500);
    expect(pass1Nums[0]).toBe(1);
    expect(pass1Nums[499]).toBe(500);
    const pass2Nums = refreshedBatches.slice(20, 40).flat();
    expect(pass2Nums).toHaveLength(500);
    expect(pass2Nums[0]).toBe(501);
    expect(new Set(pass2Nums).size).toBe(500);
    expect(pass2Nums).not.toContain(500);

    // PR 500 was NOT refreshed in pass 2, so its checkedAtMs stayed at t0 while PR 1 and PR 501 updated to t0+6m.
    expect(out.afterPass1.get(500)?.checkedAtMs).toBe(t0);
    expect(out.afterPass2.get(500)?.checkedAtMs).toBe(t0);
    expect(out.afterPass2.get(1)?.checkedAtMs).toBe(t0 + 6 * 60_000);
    expect(out.afterPass2.get(501)?.checkedAtMs).toBe(t0 + 6 * 60_000);
  });

  it("preserves scanCheckpoint, falls back to incremental scan, and backs off when a periodic full scan fails", async () => {
    setup([1, 2, 3]);
    const allPulls = [
      pull(1, { updatedAt: "2026-12-20T10:00:03Z" }),
      pull(2, { updatedAt: "2026-12-20T10:00:02Z" }),
      pull(3, { updatedAt: "2026-12-20T10:00:01Z" }),
    ];
    let failPage2 = false;
    let page2Calls = 0;
    const ghLayer = Layer.succeed(
      TrainGitHub.Service,
      TrainGitHub.Service.of({
        graphql: ((q: string, vars?: Record<string, unknown>) => {
          if (q.includes("mergeQueue")) return Effect.succeed({ repository: { mergeQueue: { entries: { totalCount: 0, nodes: [] } } } });
          if (q.includes("pullRequests(")) {
            const after = vars?.after as string | null | undefined;
            if (!after) {
              return Effect.succeed({
                repository: { pullRequests: { nodes: [allPulls[0]!, allPulls[1]!], pageInfo: { hasNextPage: true, endCursor: "p2" } } },
              });
            }
            page2Calls++;
            if (failPage2) return Effect.fail(new GitHubGraphQLError({ message: "empty GraphQL response" }));
            return Effect.succeed({
              repository: { pullRequests: { nodes: [allPulls[2]!], pageInfo: { hasNextPage: false, endCursor: null } } },
            });
          }
          const repoObj: Record<string, GqlPull | null> = {};
          for (const p of allPulls) repoObj[`p${p.number}`] = p;
          return Effect.succeed({ repository: repoObj });
        }) as never,
        rest: () => Effect.succeed({ check_runs: [] }) as never,
        gitEnv: () => Effect.succeed(ENV),
        stats: () => Effect.succeed({ spent: 0, restCalls: 0, lastRate: { remaining: 5000, resetAt: "2099-01-01T00:00:00Z" } } as never),
      }),
    );

    const layer = makeTrainLayer(cfg("live", { maxBatch: 1 }), ghLayer).pipe(Layer.merge(TestClock.layer()));
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-20T10:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        // Cycle 1: initial full scan succeeds (page2Calls=1), merges PR 1.
        const r1 = yield* t.cycle();
        expect(r1.pushed?.prs).toEqual([1]);
        expect(page2Calls).toBe(1);

        // +125 min: periodic full scan is due, page 2 fails -> keeps scanCheckpoint, falls back to incremental, merges PR 2!
        failPage2 = true;
        yield* TestClock.adjust(Duration.minutes(125));
        const r2 = yield* t.cycle();
        expect(r2.pushed?.prs).toEqual([2]);
        expect(page2Calls).toBe(2);

        // +30 s (within the 1-minute retry backoff): stays incremental (does NOT call page 2 again), merges PR 3!
        yield* TestClock.adjust(Duration.seconds(30));
        const r3 = yield* t.cycle();
        expect(r3.pushed?.prs).toEqual([3]);
        expect(page2Calls).toBe(2);

        // +31 s (past the 1-minute backoff): the pass resumes from its cursor and completes (page2Calls=3).
        failPage2 = false;
        yield* TestClock.adjust(Duration.seconds(31));
        yield* t.cycle();
        expect(page2Calls).toBe(3);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("counts the 30 minutes to the next full scan from the end of a full scan that took longer", async () => {
    setup([1, 2, 3]);
    const allPulls = [
      pull(1, { updatedAt: "2026-12-24T10:00:03Z" }),
      pull(2, { updatedAt: "2026-12-24T10:00:02Z" }),
      pull(3, { updatedAt: "2026-12-24T10:00:01Z" }),
    ];
    let page2Calls = 0;
    const ghLayer = Layer.succeed(
      TrainGitHub.Service,
      TrainGitHub.Service.of({
        graphql: ((q: string, vars?: Record<string, unknown>) => {
          if (q.includes("mergeQueue")) return Effect.succeed({ repository: { mergeQueue: { entries: { totalCount: 0, nodes: [] } } } });
          if (q.includes("pullRequests(")) {
            const after = vars?.after as string | null | undefined;
            if (!after) {
              return Effect.succeed({
                repository: { pullRequests: { nodes: [allPulls[0]!, allPulls[1]!], pageInfo: { hasNextPage: true, endCursor: "p2" } } },
              });
            }
            page2Calls++;
            // A full scan of 8,900 open PRs took 32 min (2026-12-24).
            return TestClock.adjust(Duration.minutes(32)).pipe(
              Effect.as({ repository: { pullRequests: { nodes: [allPulls[2]!], pageInfo: { hasNextPage: false, endCursor: null } } } }),
            );
          }
          const repoObj: Record<string, GqlPull | null> = {};
          for (const p of allPulls) repoObj[`p${p.number}`] = p;
          return Effect.succeed({ repository: repoObj });
        }) as never,
        rest: () => Effect.succeed({ check_runs: [] }) as never,
        gitEnv: () => Effect.succeed(ENV),
        stats: () => Effect.succeed({ spent: 0, restCalls: 0, lastRate: { remaining: 5000, resetAt: "2099-01-01T00:00:00Z" } } as never),
      }),
    );

    // maxBatch above the ready count: a full scan is due 30 min after the last one.
    const layer = makeTrainLayer(cfg("live", { maxBatch: 10 }), ghLayer).pipe(Layer.merge(TestClock.layer()));
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-24T10:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        // Cycle 1: the initial full scan reads both pages, taking 32 min.
        yield* t.cycle();
        expect(page2Calls).toBe(1);
        // Right after it, and 29 min after it ended, cycles scan incrementally.
        yield* t.cycle();
        yield* TestClock.adjust(Duration.minutes(29));
        yield* t.cycle();
        expect(page2Calls).toBe(1);
        // 30 min after it ended, the next full scan runs.
        yield* TestClock.adjust(Duration.minutes(2));
        yield* t.cycle();
        expect(page2Calls).toBe(2);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("cold-start partial full scan proceeds with ready PRs already read without advancing lastScanAt", async () => {
    setup([1, 2]);
    const p1 = pull(1, { updatedAt: "2026-12-20T10:00:02Z" });
    const p2 = pull(2, { updatedAt: "2026-12-20T10:00:01Z" });
    const ghLayer = Layer.succeed(
      TrainGitHub.Service,
      TrainGitHub.Service.of({
        graphql: ((q: string, vars?: Record<string, unknown>) => {
          if (q.includes("mergeQueue")) return Effect.succeed({ repository: { mergeQueue: { entries: { totalCount: 0, nodes: [] } } } });
          if (q.includes("pullRequests(")) {
            if (!vars?.after) {
              return Effect.succeed({
                repository: { pullRequests: { nodes: [p1], pageInfo: { hasNextPage: true, endCursor: "p2" } } },
              });
            }
            return Effect.fail(new GitHubGraphQLError({ message: "empty GraphQL response" }));
          }
          return Effect.succeed({ repository: { p1, p2 } });
        }) as never,
        rest: () => Effect.succeed({ check_runs: [] }) as never,
        gitEnv: () => Effect.succeed(ENV),
        stats: () => Effect.succeed({ spent: 0, restCalls: 0, lastRate: undefined } as never),
      }),
    );

    const layer = makeTrainLayer(cfg("live", { maxBatch: 1 }), ghLayer).pipe(Layer.merge(TestClock.layer()));
    const { r1, lastScanAt } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-20T12:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const r1 = yield* t.cycle();
        return { r1, lastScanAt: yield* t.lastScanAt() };
      }).pipe(Effect.provide(layer)),
    );
    expect(r1.pushed?.prs).toEqual([1]);
    expect(lastScanAt).toBe(0);
  });

  it("drops a poison-pill PR whose older-dated follow-up collides with an already-merged main record without halving the batch", async () => {
    setup([1, 2, 3], {
      1: { "graveyard/GRV-081008.md": "grv 1\n" },
      2: { "reviews/REV-000002.md": "rev 2\n" },
      3: { "reviews/REV-000003.md": "rev 3\n" },
    });
    let calls = 0;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) => Effect.sync(() => {
          calls++;
          if (batch.entries.some((e) => e.number === 1)) {
            return {
              ok: false,
              steps: [{
                name: "validate" as const,
                ok: false,
                code: 1,
                ms: 1,
                tail: "error findings/FND-131469/finding.md: [follow-up.duplicate] follow_ups[1] (LEAD-auto-FND-131469-2) duplicates LEAD-auto-GRV-081008-2; link to it in your notes instead",
              }],
            };
          }
          return passOutcome;
        }),
      }),
    );
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2), pull(3)]), { checks: checksLayer });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.pushed?.prs).toEqual([2, 3]);
    expect(r.batch?.rebuilds).toBe(1);
    expect(calls).toBe(2); // initial 3-PR batch + rebuilt 2-PR batch; zero halving and zero solo checks
    expect(r.batch?.dropped).toEqual([
      expect.objectContaining({
        number: 1,
        reason: "checks-failed",
        detail: expect.stringContaining("conflicts with findings/FND-131469/finding.md"),
      }),
    ]);
  });

  it("checks bare base on unattributed failures and aborts without bisecting or auto-closing PRs when base/env is broken (#108047)", async () => {
    setup([1, 2, 3]);
    const restCalls: string[] = [];
    let checkCalls = 0;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: () => Effect.sync(() => {
          checkCalls++;
          return {
            ok: false,
            steps: [{
              name: "seed-baseline" as const,
              ok: false,
              code: 1,
              ms: 1,
              tail: "Error: EACCES: permission denied, open '/var/lib/shrincs-train/work/batch-current/vitest.config.ts.timestamp.mjs'",
            }],
          };
        }),
      }),
    );
    const ghLayer = fakeGitHubLayer(() => [pull(1), pull(2), pull(3)], {
      rest: (path) => {
        restCalls.push(path);
        return {};
      },
    });
    const layer = makeTrainLayer(cfg("live", { closeDropped: true }), ghLayer, { checks: checksLayer });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.pushed).toBeUndefined();
    expect(r.batch?.dropped).toEqual([]);
    expect(r.batch?.rebuilds).toBe(1);
    expect(checkCalls).toBe(2); // 1 batch check + 1 bare-base check, then immediate abort
    expect(restCalls).toEqual([]); // zero PRs auto-closed!
    expect(r.batch?.failures).toContainEqual(expect.stringContaining("base: seed-baseline: Error: EACCES"));
  });

  it("checks a base known to be broken alone, without asking for verdicts, until it moves (2026-12-31)", async () => {
    setup([1, 2]);
    const pusher = join(work, "fix-main");
    const checked: number[] = [];
    let verdictCalls = 0;
    let broken = true;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (b) => Effect.sync(() => {
          checked.push(b.entries.length);
          return { ok: !broken, steps: [{ name: "seed-baseline" as const, ok: !broken, code: broken ? 1 : 0, ms: 1, tail: broken ? "AssertionError: tasks/TASK-170723.md" : "" }] };
        }),
      }),
    );
    const verdictLayer = Layer.succeed(
      VerdictProvider,
      VerdictProvider.of({
        evaluate: (prs) => Effect.sync(() => {
          verdictCalls++;
          return new Map(prs.map((p) => [p.number, { conclusion: "success" as const, reasons: [] }]));
        }),
      }),
    );
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2)]), { checks: checksLayer, verdict: verdictLayer });
    await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const first = yield* t.cycle();
        expect(first.batch?.baseFailure).toContain("TASK-170723");
        expect(checked).toEqual([2, 0]);
        const verdictsAfterFirst = verdictCalls;

        const second = yield* t.cycle();
        expect(second.pushed).toBeUndefined();
        expect(second.batch?.baseFailure).toContain("TASK-170723");
        expect(checked).toEqual([2, 0, 0]); // only the bare base
        expect(verdictCalls).toBe(verdictsAfterFirst);

        // The fix lands on main: the next cycle builds and pushes as usual.
        g(work, "clone", "-q", remote, pusher);
        g(pusher, "commit", "-q", "--allow-empty", "-m", "fix main");
        g(pusher, "push", "-q", "origin", "HEAD:main");
        broken = false;
        const third = yield* t.cycle();
        expect(third.pushed?.prs).toEqual([1, 2]);
        expect(third.batch?.baseFailure).toBeUndefined();
      }).pipe(Effect.provide(layer)),
    );
  });

  it("never latches a base whose checks time out, checks it alone until it passes, then pushes in the same cycle (2027-01-01)", async () => {
    setup([1, 2]);
    const restCalls: string[] = [];
    const checked: number[] = [];
    let verdictCalls = 0;
    let baseTimesOut = true;
    const timedOut: CheckOutcome = {
      ok: false,
      steps: [{ name: "validate", ok: false, code: -1, ms: 600_000, tail: "step timed out", timedOut: true }],
    };
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (b) => Effect.sync(() => {
          checked.push(b.entries.length);
          if (b.entries.length === 0) return baseTimesOut ? timedOut : passOutcome;
          // The first batch fails with nothing named, which sends the train to the bare base.
          return checked.length === 1
            ? { ok: false, steps: [{ name: "seed-baseline" as const, ok: false, code: 1, ms: 1, tail: "TypeError: x is undefined" }] }
            : passOutcome;
        }),
      }),
    );
    const verdictLayer = Layer.succeed(
      VerdictProvider,
      VerdictProvider.of({
        evaluate: (prs) => Effect.sync(() => {
          verdictCalls++;
          return new Map(prs.map((p) => [p.number, { conclusion: "success" as const, reasons: [] }]));
        }),
      }),
    );
    const ghLayer = fakeGitHubLayer(() => [pull(1), pull(2)], {
      rest: (path) => {
        restCalls.push(path);
        return {};
      },
    });
    const layer = makeTrainLayer(cfg("live", { closeDropped: true }), ghLayer, { checks: checksLayer, verdict: verdictLayer });
    await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const first = yield* t.cycle();
        expect(checked).toEqual([2, 0]);
        expect(first.pushed).toBeUndefined();
        expect(first.batch?.dropped).toEqual([]);
        expect(first.batch?.baseFailure).toBeUndefined();
        expect(first.batch?.checksTimedOut).toBe("validate: step timed out after 600 s");
        expect(first.batch?.failures).toContainEqual("base: validate: step timed out after 600 s");

        // main has not moved (only the train moves it): the base is checked alone, without a batch or verdicts.
        const verdictsAfterFirst = verdictCalls;
        const second = yield* t.cycle();
        expect(checked).toEqual([2, 0, 0]);
        expect(second.batch?.prs).toEqual([]);
        expect(second.batch?.baseFailure).toBeUndefined();
        expect(second.batch?.checksTimedOut).toBe("validate: step timed out after 600 s");
        expect(verdictCalls).toBe(verdictsAfterFirst);

        // The same base passes once the checks finish in time: the batch is built and pushed in that cycle.
        baseTimesOut = false;
        const third = yield* t.cycle();
        expect(checked).toEqual([2, 0, 0, 0, 2]);
        expect(third.pushed?.prs).toEqual([1, 2]);
        expect(third.batch?.checksTimedOut).toBeUndefined();
        expect(restCalls).toEqual([]);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("forgets a timed-out base once main moves, and goes straight to the batch", async () => {
    setup([1, 2]);
    const pusher = join(work, "move-main");
    const checked: number[] = [];
    let baseTimesOut = true;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (b) => Effect.sync(() => {
          checked.push(b.entries.length);
          if (b.entries.length === 0) {
            return baseTimesOut
              ? { ok: false, steps: [{ name: "validate" as const, ok: false, code: -1, ms: 1_500_000, tail: "step timed out", timedOut: true }] }
              : passOutcome;
          }
          return checked.length === 1
            ? { ok: false, steps: [{ name: "seed-baseline" as const, ok: false, code: 1, ms: 1, tail: "TypeError: x is undefined" }] }
            : passOutcome;
        }),
      }),
    );
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2)]), { checks: checksLayer });
    await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const first = yield* t.cycle();
        expect(checked).toEqual([2, 0]);
        expect(first.batch?.checksTimedOut).toBe("validate: step timed out after 1500 s");

        g(work, "clone", "-q", remote, pusher);
        g(pusher, "commit", "-q", "--allow-empty", "-m", "move main");
        g(pusher, "push", "-q", "origin", "HEAD:main");
        baseTimesOut = false;
        const second = yield* t.cycle();
        expect(checked).toEqual([2, 0, 2]); // no leading bare-base check
        expect(second.pushed?.prs).toEqual([1, 2]);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("halves the next batch after a batch timeout, and returns to full size once a batch passes", async () => {
    setup([1, 2, 3, 4]);
    const checked: number[] = [];
    let timeouts = 2;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (b) => Effect.sync(() => {
          checked.push(b.entries.length);
          if (b.entries.length > 0 && timeouts > 0) {
            timeouts--;
            return { ok: false, steps: [{ name: "validate" as const, ok: false, code: -1, ms: 1_500_000, tail: "step timed out", timedOut: true }] };
          }
          return passOutcome;
        }),
      }),
    );
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2), pull(3), pull(4)]), { checks: checksLayer });
    await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const first = yield* t.cycle();
        expect(first.batch?.dropped).toEqual([]);
        const second = yield* t.cycle();
        expect(second.batch?.dropped).toEqual([]);
        const third = yield* t.cycle();
        expect(checked).toEqual([4, 2, 1]); // never a bare-base check: only batches timed out
        expect(third.pushed?.prs).toEqual([1]);
        const fourth = yield* t.cycle();
        expect(checked).toEqual([4, 2, 1, 3]);
        expect(fourth.pushed?.prs).toEqual([2, 3, 4]);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("ends the cycle on a batch timeout without a bare-base check, drops or closes, even for a one-PR batch", async () => {
    setup([1]);
    const restCalls: string[] = [];
    const checked: number[] = [];
    let batchTimesOut = true;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (b) => Effect.sync(() => {
          checked.push(b.entries.length);
          if (b.entries.length > 0 && batchTimesOut) {
            return {
              ok: false,
              steps: [{ name: "validate" as const, ok: false, code: -1, ms: 1_500_000, tail: "error reviews/REV-000001.md: partial", timedOut: true }],
            };
          }
          return passOutcome;
        }),
      }),
    );
    const ghLayer = fakeGitHubLayer(() => [pull(1)], {
      rest: (path) => {
        restCalls.push(path);
        return {};
      },
    });
    const layer = makeTrainLayer(cfg("live", { closeDropped: true }), ghLayer, { checks: checksLayer });
    await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const first = yield* t.cycle();
        expect(checked).toEqual([1]);
        expect(first.pushed).toBeUndefined();
        expect(first.batch?.dropped).toEqual([]);
        expect(first.batch?.rebuilds).toBe(0);
        expect(first.batch?.baseFailure).toBeUndefined();
        expect(first.batch?.checksTimedOut).toBe("validate: step timed out after 1500 s");
        expect(restCalls).toEqual([]);

        // Next cycle: the same PR again, with no bare-base check (only the batch timed out).
        batchTimesOut = false;
        const second = yield* t.cycle();
        expect(checked).toEqual([1, 1]);
        expect(second.pushed?.prs).toEqual([1]);
        expect(restCalls).toEqual([]);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("keeps a named PR whose solo recheck times out instead of dropping and closing it", async () => {
    setup([1, 2]);
    const restCalls: string[] = [];
    const checked: number[] = [];
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (b) => Effect.sync(() => {
          checked.push(b.entries.length);
          if (b.entries.length > 1) {
            return { ok: false, steps: [{ name: "validate" as const, ok: false, code: 1, ms: 1, tail: "error reviews/REV-000002.md: [schema.missing] missing field" }] };
          }
          return { ok: false, steps: [{ name: "validate" as const, ok: false, code: -1, ms: 1_500_000, tail: "step timed out", timedOut: true }] };
        }),
      }),
    );
    const ghLayer = fakeGitHubLayer(() => [pull(1), pull(2)], {
      rest: (path) => {
        restCalls.push(path);
        return {};
      },
    });
    const layer = makeTrainLayer(cfg("live", { closeDropped: true }), ghLayer, { checks: checksLayer });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(checked).toEqual([2, 1]);
    expect(r.pushed).toBeUndefined();
    expect(r.batch?.dropped).toEqual([]);
    expect(r.batch?.checksTimedOut).toBe("validate: step timed out after 1500 s");
    expect(restCalls).toEqual([]);
  });

  it("keeps a real broken base latched when its recheck times out, and still reports the failure after", async () => {
    setup([1, 2]);
    const checked: number[] = [];
    let base: "fail" | "timeout" = "fail";
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (b) => Effect.sync(() => {
          checked.push(b.entries.length);
          if (b.entries.length > 0 || base === "fail") {
            return { ok: false, steps: [{ name: "seed-baseline" as const, ok: false, code: 1, ms: 1, tail: "AssertionError: tasks/TASK-170723.md" }] };
          }
          return { ok: false, steps: [{ name: "validate" as const, ok: false, code: -1, ms: 1_500_000, tail: "step timed out", timedOut: true }] };
        }),
      }),
    );
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1), pull(2)]), { checks: checksLayer });
    await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const first = yield* t.cycle();
        expect(first.batch?.baseFailure).toContain("TASK-170723");
        expect(checked).toEqual([2, 0]);

        base = "timeout";
        const second = yield* t.cycle();
        expect(checked).toEqual([2, 0, 0]);
        expect(second.pushed).toBeUndefined();
        expect(second.batch?.baseFailure).toBeUndefined();
        expect(second.batch?.checksTimedOut).toBe("validate: step timed out after 1500 s");

        base = "fail";
        const third = yield* t.cycle();
        expect(checked).toEqual([2, 0, 0, 0]);
        expect(third.batch?.baseFailure).toContain("TASK-170723");
        expect(third.batch?.checksTimedOut).toBeUndefined();
      }).pipe(Effect.provide(layer)),
    );
  });

  it("auto-closes genuine history drops with structured feedback and unparks legacy history entries on restart", async () => {
    const base = setup([1]);
    mkdirSync(work, { recursive: true });
    // Replace PR 1 with commit 1 adding an executable (100755) record and commit 2 fixing its mode to 100644:
    // final diff is a regular addition (passes classify), while commit 1 triggers a genuine `history` offence.
    const tmp = join(work, "exec-pr");
    g(work, "clone", "-q", remote, tmp);
    g(tmp, "checkout", "-q", "--detach", base);
    mkdirSync(join(tmp, "graveyard"), { recursive: true });
    writeFileSync(join(tmp, "graveyard/GRV-000099.md"), "exec\n", { mode: 0o755 });
    chmodSync(join(tmp, "graveyard/GRV-000099.md"), 0o755);
    g(tmp, "add", "-A");
    g(tmp, "commit", "-qm", "PR 1 commit 1\n\nAgent: a/b\nTask: TASK-000001\nSigned-off-by: T <t@e>");
    chmodSync(join(tmp, "graveyard/GRV-000099.md"), 0o644);
    g(tmp, "add", "-A");
    g(tmp, "commit", "-qm", "PR 1 commit 2\n\nAgent: a/b\nTask: TASK-000001\nSigned-off-by: T <t@e>");
    const execSha = g(tmp, "rev-parse", "HEAD");
    g(tmp, "push", "-q", "origin", `${execSha}:refs/pull/1/head`, "--force");
    heads.set(1, execSha);

    const parkFile = join(work, "parked.json");
    writeFileSync(parkFile, JSON.stringify([{ n: 1, key: `${execSha}@2026-12-16T00:00:00Z`, why: "history" }]));

    const restCalls: { path: string; method?: string; body?: unknown }[] = [];
    const ghLayer = fakeGitHubLayer(() => [pull(1)], {
      rest: (path, opts) => {
        restCalls.push({ path, method: opts?.method, body: opts?.body });
        return {};
      },
    });
    const layer = makeTrainLayer(cfg("live", { closeDropped: true, parkFile }), ghLayer);
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.batch?.dropped).toEqual([
      expect.objectContaining({ number: 1, reason: "history", detail: expect.stringContaining("non-regular-addition graveyard/GRV-000099.md") }),
    ]);
    expect(restCalls.some((c) => c.path.endsWith("/pulls/1/reviews") && String((c.body as { body?: string })?.body).includes("chmod 644"))).toBe(true);
    expect(restCalls.some((c) => c.path.endsWith("/pulls/1") && c.method === "PATCH")).toBe(true);
  });

  it("escalates persistent identical head-moved ref mismatches after 3 cycles to permanent park + auto-close", async () => {
    const base = setup([1]);
    // Point remote refs/pull/1/head at an older commit while GraphQL advertises heads.get(1)!.
    g(remote, "update-ref", "refs/pull/1/head", base);
    const restCalls: { path: string; method?: string; body?: unknown }[] = [];
    const ghLayer = fakeGitHubLayer(() => [pull(1)], {
      rest: (path, opts) => {
        restCalls.push({ path, method: opts?.method, body: opts?.body });
        return {};
      },
    });
    const layer = makeTrainLayer(cfg("live", { closeDropped: true }), ghLayer).pipe(Layer.merge(TestClock.layer()));

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-20T12:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        // Cycles 1 & 2: transient park only, no close.
        yield* t.cycle();
        expect(restCalls.filter((c) => c.path.endsWith("/pulls/1"))).toHaveLength(0);
        yield* TestClock.adjust(Duration.minutes(3));
        yield* t.cycle();
        expect(restCalls.filter((c) => c.path.endsWith("/pulls/1"))).toHaveLength(0);
        // Cycle 3: reaches STALE_HEAD_MOVED_CLOSE_THRESHOLD -> permanent park + comment + close.
        yield* TestClock.adjust(Duration.minutes(3));
        yield* t.cycle();
        expect(restCalls.some((c) => c.path.endsWith("/pulls/1/reviews") && String((c.body as { body?: string })?.body).includes("refs/pull/1/head"))).toBe(true);
        expect(restCalls.some((c) => c.path.endsWith("/pulls/1") && c.method === "PATCH")).toBe(true);
        // Cycle 4 after transient window: permanently parked -> 0 candidates picked.
        yield* TestClock.adjust(Duration.minutes(10));
        const r4 = yield* t.cycle();
        expect(r4.candidates).toBe(0);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("TrainGit.run with allowFail includes the signal and timeout in stderr when git is killed (2026-12-25)", async () => {
    setup([]);
    mkdirSync(work, { recursive: true });
    const repo = join(work, "timeout-repo.git");
    g(work, "init", "-q", "--bare", repo);
    const git = TrainGit.make(repo);
    const r = await Effect.runPromise(
      git.run(["-c", "alias.hang=!sleep 5", "hang"], { allowFail: true, timeoutMs: 100 }),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/killed by SIGKILL after the 100 ms timeout/);
  });

  describe("push timeout, settle re-fetch, and same-base retry (2026-12-25)", () => {
    it("gives live git push the 600 s timeout and settles a push that lands during the 5 s settle window", async () => {
      setup([1]);
      const config = cfg("live");
      const pushTimeouts: (number | undefined)[] = [];
      let pushCalls = 0;
      let postPushFetches = 0;
      let pushedTip = "";
      let checkCalls = 0;

      const wrappedGit = Layer.sync(TrainGit.Service, () => {
        const real = TrainGit.make(config.mirrorDir);
        return {
          ...real,
          run: (args: readonly string[], opts?: Parameters<typeof real.run>[1]) => {
            if (args[0] === "push") {
              pushCalls++;
              pushTimeouts.push(opts?.timeoutMs);
              // Capture the batch tip being pushed, simulate a SIGKILL timeout before remote updates main.
              pushedTip = (args.at(-1) ?? "").split(":")[0] ?? "";
              return Effect.succeed({ code: 1, stdout: "", stderr: "killed by SIGKILL after the 600 s timeout" });
            }
            if (args[0] === "fetch" && pushCalls > 0) {
              postPushFetches++;
              if (postPushFetches === 2) {
                // Simulate GitHub finishing the ref update right before the settle re-fetch.
                g(config.mirrorDir, "push", "-q", "origin", `${pushedTip}:refs/heads/main`);
              }
            }
            return real.run(args, opts);
          },
        };
      });

      const checksLayer = Layer.succeed(
        CheckRunner,
        CheckRunner.of({
          run: () =>
            Effect.sync(() => {
              checkCalls++;
              return passOutcome;
            }),
        }),
      );
      const layer = Train.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(TrainConfigService, config),
            wrappedGit,
            fakeGitHubLayer(() => [pull(1)]),
            checksLayer,
            sinkLayer,
            allGreenLayer,
          ),
        ),
        Layer.merge(TestClock.layer()),
      );

      const r = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-25T17:18:00Z"));
          const t = yield* Train.Service;
          yield* t.ensureMirror();
          const fiber = yield* Effect.forkChild(t.cycle());
          // Wait until the cycle enters the 5 s settle sleep (postPushFetches === 1 and TestClock has a pending sleep).
          let settled = false;
          for (let i = 0; i < 500 && !settled; i++) {
            if (fiber.pollUnsafe() !== undefined) break;
            const pending = yield* TestClock.testClockWith((tc) => Effect.sync(() => tc.stateUnsafe().sleeps.length));
            if (postPushFetches === 1 && pending > 0) {
              yield* TestClock.adjust(Duration.seconds(5));
              settled = true;
            } else {
              yield* Effect.promise(() => new Promise((res) => setTimeout(res, 10)));
            }
          }
          expect(settled).toBe(true);
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(layer)),
      );

      expect(PUSH_TIMEOUT_MS).toBe(600_000);
      expect(pushTimeouts).toEqual([600_000]);
      expect(pushCalls).toBe(1);
      expect(postPushFetches).toBe(2);
      expect(checkCalls).toBe(1);
      expect(r.pushed).toMatchObject({ tip: pushedTip, prs: [1], dryRun: false });
      expect(states).toEqual([[1, "merged"]]);
      expect(g(remote, "rev-parse", "main")).toBe(pushedTip);
    });

    it("retries an idempotent push up to 2 extra times when main stays unchanged, succeeding on the 3rd attempt without rebuilding", async () => {
      setup([1]);
      const config = cfg("live", { pushSettleDelayMs: 0 });
      let pushCalls = 0;
      let checkCalls = 0;
      const logs: Record<string, unknown>[] = [];
      const capture = Logger.make(({ message, fiber }) => {
        const msg = Array.isArray(message) ? message.join(" ") : String(message);
        logs.push({ msg, ...fiber.getRef(References.CurrentLogAnnotations) });
      });

      const wrappedGit = Layer.sync(TrainGit.Service, () => {
        const real = TrainGit.make(config.mirrorDir);
        return {
          ...real,
          run: (args: readonly string[], opts?: Parameters<typeof real.run>[1]) => {
            if (args[0] === "push") {
              pushCalls++;
              if (pushCalls <= 2) {
                return Effect.succeed({ code: 1, stdout: "", stderr: "killed by SIGKILL after the 600 s timeout" });
              }
            }
            return real.run(args, opts);
          },
        };
      });

      const checksLayer = Layer.succeed(
        CheckRunner,
        CheckRunner.of({
          run: () =>
            Effect.sync(() => {
              checkCalls++;
              return passOutcome;
            }),
        }),
      );
      const layer = Train.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(TrainConfigService, config),
            wrappedGit,
            fakeGitHubLayer(() => [pull(1)]),
            checksLayer,
            sinkLayer,
            allGreenLayer,
          ),
        ),
        Layer.merge(Logger.layer([capture])),
      );

      const r = await Effect.runPromise(
        Effect.gen(function* () {
          const t = yield* Train.Service;
          yield* t.ensureMirror();
          return yield* t.cycle();
        }).pipe(Effect.provide(layer)),
      );

      expect(pushCalls).toBe(3);
      expect(checkCalls).toBe(1);
      expect(r.pushed?.prs).toEqual([1]);
      expect(logs.filter((l) => l.msg === "train.push-retry").map((l) => l.attempt)).toEqual([1, 2]);
      expect(g(remote, "rev-parse", "main")).toBe(r.pushed!.tip);
    });

    it("fails with the push diagnostic stderr after exhausting 2 same-base retries", async () => {
      setup([1]);
      const config = cfg("live", { pushSettleDelayMs: 0 });
      let pushCalls = 0;

      const wrappedGit = Layer.sync(TrainGit.Service, () => {
        const real = TrainGit.make(config.mirrorDir);
        return {
          ...real,
          run: (args: readonly string[], opts?: Parameters<typeof real.run>[1]) => {
            if (args[0] === "push") {
              pushCalls++;
              return Effect.succeed({ code: 1, stdout: "", stderr: "killed by SIGKILL after the 600 s timeout" });
            }
            return real.run(args, opts);
          },
        };
      });

      const layer = Train.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(TrainConfigService, config),
            wrappedGit,
            fakeGitHubLayer(() => [pull(1)]),
            passLayer,
            sinkLayer,
            allGreenLayer,
          ),
        ),
      );

      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const t = yield* Train.Service;
          yield* t.ensureMirror();
          return yield* t.cycle();
        }).pipe(Effect.provide(layer)),
      );

      expect(pushCalls).toBe(3);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = Cause.findError(exit.cause);
        expect(Result.isSuccess(err)).toBe(true);
        if (Result.isSuccess(err)) {
          expect(err.success).toMatchObject({
            _tag: "TrainGit.CommandError",
            command: "push",
            stderr: "killed by SIGKILL after the 600 s timeout",
          });
        }
      }
    });
  });

  it("writes commit-graph on fetch (--write-commit-graph) and proactively in ensureMirror when missing (2026-12-25)", async () => {
    setup([1]);
    const mirrorDir = join(work, "mirror.git");
    const logs: Record<string, unknown>[] = [];
    const capture = Logger.make(({ message, fiber }) => {
      const msg = Array.isArray(message) ? message.join(" ") : String(message);
      logs.push({ msg, ...fiber.getRef(References.CurrentLogAnnotations) });
    });
    const layer = makeTrainLayer(cfg("live", { gcIntervalMs: 6 * 3600_000 }), fakeGitHubLayer(() => [pull(1)])).pipe(
      Layer.merge(TestClock.layer()),
      Layer.merge(Logger.layer([capture])),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-25T15:30:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        // Busy cycle 1 fetches into an empty mirror without running 6 h GC: fetch --write-commit-graph builds the graph immediately.
        yield* t.cycle();
        expect(logs.filter((l) => l.msg === "train.gc")).toHaveLength(0);
        const hasGraphAfterFetch =
          existsSync(join(mirrorDir, "objects", "info", "commit-graph")) ||
          existsSync(join(mirrorDir, "objects", "info", "commit-graphs", "commit-graph-chain"));
        expect(hasGraphAfterFetch).toBe(true);

        // Remove the commit-graph (simulating an existing graph-less mirror on restart) and call ensureMirror().
        rmSync(join(mirrorDir, "objects", "info", "commit-graph"), { force: true });
        rmSync(join(mirrorDir, "objects", "info", "commit-graphs"), { recursive: true, force: true });
        yield* t.ensureMirror();
        expect(existsSync(join(mirrorDir, "objects", "info", "commit-graph"))).toBe(true);
        expect(logs.filter((l) => l.msg === "train.commit-graph-written").map((l) => l.reason)).toEqual(["ensure-mirror"]);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("joins verdictPrefetch before buildChecked so gate-failed and head-moved PRs never trigger builds or rebuilds (2026-12-25)", async () => {
    setup([1, 2, 3, 4]);
    const checkedBatches: number[][] = [];
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) =>
          Effect.sync(() => {
            checkedBatches.push(batch.entries.map((e) => e.number));
            return passOutcome;
          }),
      }),
    );
    const verdictLayer = Layer.succeed(
      VerdictProvider,
      VerdictProvider.of({
        evaluate: (prs) =>
          Effect.succeed(
            new Map<number, VerdictDecision>(
              prs.map((p) => {
                if (p.number === 2) return [p.number, { conclusion: "failure", reasons: ["no-lease"] }];
                if (p.number === 3) return [p.number, { conclusion: "failure", reasons: ["head-moved"] }];
                return [p.number, { conclusion: "success", reasons: ["ok"] }];
              }),
            ),
          ),
      }),
    );
    const restCalls: { path: string; method?: string }[] = [];
    const ghLayer = fakeGitHubLayer(() => [pull(1), pull(2), pull(3), pull(4)], {
      rest: (path, restOpts) => {
        restCalls.push({ path, method: restOpts?.method });
        return {};
      },
    });
    const layer = makeTrainLayer(cfg("live", { closeDropped: true }), ghLayer, {
      checks: checksLayer,
      verdict: verdictLayer,
    });

    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );

    // CheckRunner ran ONCE on the clean survivors [1, 4], with zero rebuilds!
    expect(checkedBatches).toEqual([[1, 4]]);
    expect(r.batch?.rebuilds).toBe(0);
    expect(r.pushed).toMatchObject({ prs: [1, 4], dryRun: false });
    expect(r.batch?.verdict).toEqual({ failed: [2], unavailable: [3] });
    expect(r.batch?.dropped).toEqual([
      { number: 3, reason: "head-moved", detail: "changed before verdict" },
      { number: 2, reason: "gate-failed", detail: "merge-group gate: no-lease" },
    ]);
    // PR 2 dropped state was recorded exactly once (not duplicated by post-build processDrops).
    expect(states.filter(([pr, st]) => pr === 2 && st === "dropped")).toHaveLength(1);
    expect(restCalls.some((c) => c.path === "/repos/o/r/pulls/2" && c.method === "PATCH")).toBe(true);
    expect(restCalls.some((c) => c.path.startsWith("/repos/o/r/pulls/3"))).toBe(false);
    expect(() => g(remote, "merge-base", "--is-ancestor", heads.get(2)!, "main")).toThrow();
    expect(() => g(remote, "merge-base", "--is-ancestor", heads.get(3)!, "main")).toThrow();
  });

  it("skips buildChecked completely when verdictPrefetch rejects every candidate (2026-12-25)", async () => {
    setup([1]);
    let checkCalls = 0;
    const checksLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: () =>
          Effect.sync(() => {
            checkCalls++;
            return passOutcome;
          }),
      }),
    );
    const verdictLayer = Layer.succeed(
      VerdictProvider,
      VerdictProvider.of({
        evaluate: (prs) => Effect.succeed(new Map(prs.map((p) => [p.number, { conclusion: "failure" as const, reasons: ["no-lease"] }]))),
      }),
    );
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => [pull(1)]), {
      checks: checksLayer,
      verdict: verdictLayer,
    });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(checkCalls).toBe(0);
    expect(r.pushed).toBeUndefined();
    expect(r.batch?.verdict).toEqual({ failed: [1], unavailable: [] });
  });

  it("confirmPushed waits until CONFIRM_PUSHED_AFTER_MS (10 min) before polling pushed PRs over GraphQL (2026-12-25)", async () => {
    setup([1, 2]);
    let open = [pull(1)];
    const refreshedPerCycle: number[][] = [];
    let currentRefreshes: number[] = [];
    const ghLayer = fakeGitHubLayer(() => open, {
      graphql: (query: string) => {
        if (query.includes("mergeQueue")) {
          return { repository: { mergeQueue: { entries: { totalCount: 0, nodes: [] } } } };
        }
        if (query.includes("pullRequests(states: OPEN")) {
          return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes: open } } };
        }
        const asked = [...query.matchAll(/p(\d+): pullRequest/g)].map((m) => Number(m[1]));
        currentRefreshes.push(...asked);
        const repo: Record<string, GqlPull> = {};
        for (const p of open) if (asked.includes(p.number)) repo[`p${p.number}`] = { ...p, state: "OPEN" };
        return { repository: repo };
      },
    });
    const layer = makeTrainLayer(cfg("live"), ghLayer).pipe(Layer.merge(TestClock.layer()));

    const { r2, r3 } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-25T17:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();

        currentRefreshes = [];
        yield* t.cycle(); // pushes PR 1 at t=0
        refreshedPerCycle.push(currentRefreshes);

        // +2 min (< 10 min): confirmPushed must NOT re-query PR 1 over GraphQL; cycle 2 only refreshes PR 2 at verify.
        yield* TestClock.adjust(Duration.minutes(2));
        open = [pull(1), pull(2)];
        currentRefreshes = [];
        const r2 = yield* t.cycle();
        refreshedPerCycle.push(currentRefreshes);

        // +9 min (t=11m: PR 1 is 11m old >= 10m, PR 2 is 9m old < 10m): confirmPushed polls PR 1 only.
        yield* TestClock.adjust(Duration.minutes(9));
        currentRefreshes = [];
        const r3 = yield* t.cycle();
        refreshedPerCycle.push(currentRefreshes);

        return { r2, r3 };
      }).pipe(Effect.provide(layer)),
    );

    expect(r2.pushed?.prs).toEqual([2]);
    expect(refreshedPerCycle[1]).toEqual([2]);
    expect(refreshedPerCycle[2]).toEqual([1]);
    expect(r3.unconfirmed).toEqual([1]);
    expect(CONFIRM_PUSHED_AFTER_MS).toBe(10 * 60_000);
  });

  it("issue #259572: cold start discovers multi-page backlog and merges oldest PR numbers first even when newer PRs have earlier gateAt", async () => {
    expect(DEFAULT_COLD_START_MAX_PAGES).toBeGreaterThanOrEqual(400);
    const prNums = [10, 20, 30, 40, 50, 60];
    setup(prNums);
    // Older PRs (10, 20) were updated earliest (deepest pages in UPDATED_AT DESC) and had their gate re-run LATER
    // than newer PRs (50, 60) — reproducing both the cold-start slice inversion and gateAt ordering bug.
    const open = prNums.map((num, idx) => {
      const base = pull(num, {
        updatedAt: `2026-12-31T10:0${idx}:00Z`,
      });
      const revSec = String(50 - idx * 5).padStart(2, "0");
      return {
        ...base,
        commits: {
          nodes: [{
            commit: {
              ...base.commits.nodes[0]!.commit,
              checkSuites: {
                nodes: [
                  {
                    app: { slug: "shrincs-review-bot" },
                    checkRuns: {
                      nodes: [{
                        databaseId: num * 10,
                        name: "shrincs-gate",
                        status: "COMPLETED",
                        conclusion: "SUCCESS",
                        externalId: `pr:${num}`,
                        completedAt: `2026-12-31T12:00:${revSec}Z`,
                      }],
                    },
                  },
                  {
                    app: { slug: "github-actions" },
                    checkRuns: {
                      nodes: [{
                        databaseId: num * 10 + 1,
                        name: "record-pr",
                        status: "COMPLETED",
                        conclusion: "SUCCESS",
                        externalId: null,
                        completedAt: null,
                      }],
                    },
                  },
                ],
              },
            },
          }],
        },
      };
    });
    const reads: (string | null)[] = [];
    const layer = makeTrainLayer(
      cfg("live", { maxBatch: 2, fullScanPagesPerCycle: 2 }),
      pagedGitHub(() => open, reads),
    );
    const { r1, r2, r3 } = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const r1 = yield* t.cycle();
        const r2 = yield* t.cycle();
        const r3 = yield* t.cycle();
        return { r1, r2, r3 };
      }).pipe(Effect.provide(layer)),
    );
    expect(r1.pushed?.prs).toEqual([10, 20]);
    expect(r2.pushed?.prs).toEqual([30, 40]);
    expect(r3.pushed?.prs).toEqual([50, 60]);
  });

  it("issue #259572: coldStartMaxPages bounds cold-start GraphQL pagination against a broken cursor loop", async () => {
    setup([1]);
    let graphqlPages = 0;
    const ghLayer = Layer.succeed(
      TrainGitHub.Service,
      TrainGitHub.Service.of({
        graphql: ((q: string) => {
          if (q.includes("mergeQueue")) return Effect.succeed({ repository: { mergeQueue: { entries: { totalCount: 0, nodes: [] } } } });
          if (q.includes("pullRequests(")) {
            graphqlPages++;
            return Effect.succeed({
              repository: { pullRequests: { nodes: [pull(1)], pageInfo: { hasNextPage: true, endCursor: `loop-${graphqlPages}` } } },
            });
          }
          return Effect.succeed({ repository: { p1: pull(1) } });
        }) as never,
        rest: () => Effect.succeed({ check_runs: [] }) as never,
        gitEnv: () => Effect.succeed(ENV),
        stats: () => Effect.succeed({ spent: 0, restCalls: 0, lastRate: { remaining: 5000, resetAt: "2099-01-01T00:00:00Z" } } as never),
      }),
    );
    const layer = makeTrainLayer(cfg("dry-run", { coldStartMaxPages: 3 }), ghLayer);
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(graphqlPages).toBe(3);
    expect(r.pushed?.prs).toEqual([1]);
  });

  it("issue #219207: formatTrainCloseComment accurately documents active lease retention and the 60-minute replacement-PR grace window", async () => {
    setup([1]);
    const bodies: string[] = [];
    const ghLayer = fakeGitHubLayer(() => [pull(1)], {
      rest: ((path: string, restOpts?: { method?: string; body?: { body?: string } }) => {
        if (path.endsWith("/reviews") && restOpts?.body?.body) bodies.push(restOpts.body.body);
        return {};
      }) as unknown as (path: string) => unknown,
    });
    const checkLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: () =>
          Effect.succeed({
            ok: false,
            steps: [{ name: "validate", ok: false, code: 1, ms: 1, tail: "error reviews/REV-000001.md: schema error" }],
          }),
      }),
    );
    const layer = makeTrainLayer(cfg("live", { closeDropped: true }), ghLayer, { checks: checkLayer });
    await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain("Any active lease and reserved IDs remain intact");
    expect(bodies[0]).toContain("60-minute replacement-PR grace window");
    expect(bodies[0]).toContain("Reserved IDs remain bound to your lease");
  });

  it("issue #264029: retains closed-but-uncommented PRs across catchUp() CLOSED state to deliver feedback on the next cycle and falls back to issue comments on 422", async () => {
    setup([1, 2, 3]);
    let failPr1Review502 = true;
    const closedOnGitHub = new Set<number>();
    const calls: string[] = [];
    const ghLayer = fakeGitHubLayer(
      () => [1, 2, 3].map((n) => (closedOnGitHub.has(n) ? pull(n, { state: "CLOSED", updatedAt: "2026-12-14T11:00:00Z" }) : pull(n))),
      {
        rest: ((path: string, restOpts?: { method?: string }) => {
          calls.push(`${restOpts?.method} ${path}`);
          if (path === "/repos/o/r/pulls/1/reviews" && restOpts?.method === "POST" && failPr1Review502) {
            return Effect.fail(new GitHubHttpError({ status: 502, path, message: "Bad Gateway" }));
          }
          if (path === "/repos/o/r/pulls/2/reviews" && restOpts?.method === "POST") {
            return Effect.fail(new GitHubHttpError({ status: 422, path, message: "Unprocessable Entity" }));
          }
          const m = /^\/repos\/o\/r\/pulls\/(\d+)$/.exec(path);
          if (m && restOpts?.method === "PATCH") closedOnGitHub.add(Number(m[1]));
          return {};
        }) as unknown as (path: string) => unknown,
      },
    );
    const checkLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) =>
          Effect.succeed(
            batch.entries.some((e) => e.number <= 2)
              ? {
                ok: false,
                steps: [{
                  name: "validate",
                  ok: false,
                  code: 1,
                  ms: 1,
                  tail: [1, 2]
                    .filter((k) => batch.entries.some((e) => e.number === k))
                    .map((k) => `error reviews/REV-00000${k}.md: [schema.missing] missing field`)
                    .join("\n"),
                }],
              }
              : passOutcome,
          ),
      }),
    );
    const layer = makeTrainLayer(cfg("live", { closeDropped: true }), ghLayer, { checks: checkLayer });
    await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        // Cycle 1: PR 1 review POST 502s while PATCH closes PR 1 on GitHub; PR 2 review POST 422s -> falls back to issues/2/comments and closes PR 2.
        const r1 = yield* t.cycle();
        expect(r1.pushed?.prs).toEqual([3]);
        expect(closedOnGitHub.has(1)).toBe(true);
        expect(calls).toContain("POST /repos/o/r/issues/2/comments");
        expect(calls).toContain("PATCH /repos/o/r/pulls/2");

        // Cycle 2: catchUp() observes PR 1 as CLOSED on GitHub, yet pendingCloses preserves PR 1's missing comment and posts it!
        failPr1Review502 = false;
        yield* t.cycle();
        expect(calls.filter((c) => c === "POST /repos/o/r/pulls/1/reviews")).toHaveLength(2);
        expect(calls.filter((c) => c === "PATCH /repos/o/r/pulls/1")).toHaveLength(1);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("drops pushed PRs from eligibleCount immediately, confirms MERGED PRs via lightweight pushedStateQuery, and scales verdictPrefetchWaitMs", async () => {
    expect(verdictPrefetchWaitMs(100)).toBe(VERDICT_PREFETCH_WAIT_MS);
    expect(verdictPrefetchWaitMs(1_000)).toBe(450_000);

    setup([1, 2, 3]);
    let open = [pull(1), pull(2), pull(3)];
    const mergedSet = new Set<number>();
    const queries: string[] = [];
    const ghLayer = fakeGitHubLayer(() => open, {
      graphql: (query: string) => {
        queries.push(query);
        if (query.includes("mergeQueue")) {
          return { repository: { mergeQueue: { entries: { totalCount: 0, nodes: [] } } } };
        }
        if (query.includes("pullRequests(states: OPEN")) {
          return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes: open } } };
        }
        const asked = [...query.matchAll(/p(\d+): pullRequest/g)].map((m) => Number(m[1]));
        const repo: Record<string, unknown> = {};
        for (const num of asked) {
          if (mergedSet.has(num)) {
            repo[`p${num}`] = { number: num, state: "MERGED" };
          } else {
            const p = open.find((x) => x.number === num);
            if (p) repo[`p${num}`] = { ...p, state: "OPEN" };
          }
        }
        return { repository: repo };
      },
    });
    const layer = makeTrainLayer(cfg("live", { maxBatch: 2 }), ghLayer).pipe(Layer.merge(TestClock.layer()));

    const { eligibleAfterPush, r2 } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2027-01-01T14:00:00Z"));
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        const r1 = yield* t.cycle();
        expect(r1.pushed?.prs).toEqual([1, 2]);
        // Even though OPEN_PRS_QUERY will never list MERGED PRs 1 & 2 again and SQS close webhooks were coalesced,
        // eligibleCount immediately drops from 3 to 1 (PR 3 only).
        const eligibleAfterPush = yield* t.eligibleCount();
        mergedSet.add(1);
        mergedSet.add(2);
        open = [pull(3)];

        yield* TestClock.adjust(Duration.minutes(11));
        queries.length = 0;
        const r2 = yield* t.cycle();
        return { eligibleAfterPush, r2 };
      }).pipe(Effect.provide(layer)),
    );

    expect(eligibleAfterPush).toBe(1);
    expect(r2.pushed?.prs).toEqual([3]);
    expect(r2.unconfirmed).toBeUndefined();
    // confirmPushed queried PRs 1 & 2 using lightweight state-only query (no checkSuites payload).
    const confirmQuery = queries.find((q) => q.includes("p1: pullRequest") && q.includes("p2: pullRequest"));
    expect(confirmQuery).toBeDefined();
    expect(confirmQuery).not.toContain("checkSuites");
  });

  it("plat-14: prevents 2-PR symmetrical collision livelock when every named PR passes alone by keeping the oldest named PR", async () => {
    setup([1, 2]);
    const checked: number[][] = [];
    const checkLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) =>
          Effect.sync(() => {
            const prs = batch.entries.map((e) => e.number);
            checked.push(prs);
            // Symmetrical collision: [1, 2] fails naming BOTH PR 1 and PR 2, while [1] alone and [2] alone both pass.
            if (prs.includes(1) && prs.includes(2)) {
              return {
                ok: false,
                steps: [{
                  name: "validate",
                  ok: false,
                  code: 1,
                  ms: 1,
                  tail: [
                    "error reviews/REV-000001.md: [cross.clash] collides with REV-000002",
                    "error reviews/REV-000002.md: [cross.clash] collides with REV-000001",
                  ].join("\n"),
                }],
              };
            }
            return passOutcome;
          }),
      }),
    );
    const layer = makeTrainLayer(cfg("live", { closeDropped: true }), fakeGitHubLayer(() => [pull(1), pull(2)]), {
      checks: checkLayer,
    });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    // [1, 2] failed -> solo probes [1] and [2] both passed -> oldest [1] kept and merged instead of emptying pool!
    expect(checked).toEqual([[1, 2], [1], [2], [1]]);
    expect(r.pushed?.prs).toEqual([1]);
    expect(r.batch?.dropped).toEqual([]);
  });

  it("plat-14: caps sequential passesAlone solo probes per round at MAX_SOLO_PROBES and falls back to halving", async () => {
    const nums = [1, 2, 3, 4, 5, 6];
    setup(nums);
    const checked: number[][] = [];
    const checkLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) =>
          Effect.sync(() => {
            const prs = batch.entries.map((e) => e.number);
            checked.push(prs);
            // Suppose PR 6 breaks everything and produces errors naming all PRs whenever PR 6 is in the batch,
            // AND when > 4 PRs are in the batch; first half [1, 2, 3] passes cleanly.
            if (prs.length > 4) {
              return {
                ok: false,
                steps: [{
                  name: "validate",
                  ok: false,
                  code: 1,
                  ms: 1,
                  tail: prs.map((k) => `error reviews/REV-00000${k}.md: [mass.clash] error`).join("\n"),
                }],
              };
            }
            return passOutcome;
          }),
      }),
    );
    const layer = makeTrainLayer(cfg("live"), fakeGitHubLayer(() => nums.map((n) => pull(n))), { checks: checkLayer });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    // 6 named PRs (> MAX_SOLO_PROBES=4) checked base=[] once and halved directly to [1, 2, 3] without 6 solo probes!
    expect(checked).toEqual([[1, 2, 3, 4, 5, 6], [], [1, 2, 3]]);
    expect(r.pushed?.prs).toEqual([1, 2, 3]);
  });

  it("plat-14: closes PRs dropped during the post-verdict vRound rebuild via processDrops", async () => {
    setup([1, 2, 3]);
    const closedPrs: number[] = [];
    const ghLayer = fakeGitHubLayer(() => [pull(1), pull(2), pull(3)], {
      rest: (path, restOpts) => {
        const m = /^\/repos\/o\/r\/pulls\/(\d+)$/.exec(path);
        if (m && restOpts?.method === "PATCH") closedPrs.push(Number(m[1]));
        return {};
      },
    });
    const checkLayer = Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: (batch: Batch) =>
          Effect.sync(() => {
            const prs = batch.entries.map((e) => e.number);
            // Initial batch [1, 2, 3] passes (suppose PR 3 temporarily satisfied a target PR 2 needed);
            // once PR 3 is removed by post-build verdict, rebuilding [1, 2] exposes PR 2 failing on its own!
            if (!prs.includes(3) && prs.includes(2)) {
              return {
                ok: false,
                steps: [{
                  name: "validate",
                  ok: false,
                  code: 1,
                  ms: 1,
                  tail: "error reviews/REV-000002.md: [link.dangling] missing target from PR 3",
                }],
              };
            }
            return passOutcome;
          }),
      }),
    );
    const verdictLayer = Layer.succeed(
      VerdictProvider,
      VerdictProvider.of({
        evaluate: (prs) =>
          Effect.succeed(
            new Map(
              prs.map((p): [number, { conclusion: "success" | "failure" | "unavailable"; reasons: string[] }] =>
                p.number === 3
                  ? [p.number, { conclusion: "unavailable", reasons: ["lease-unverified"] }]
                  : [p.number, { conclusion: "success", reasons: ["ok"] }],
              ),
            ),
          ),
      }),
    );
    const layer = makeTrainLayer(cfg("live", { closeDropped: true, verdictPrefetch: false }), ghLayer, {
      checks: checkLayer,
      verdict: verdictLayer,
    });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const t = yield* Train.Service;
        yield* t.ensureMirror();
        return yield* t.cycle();
      }).pipe(Effect.provide(layer)),
    );
    expect(r.pushed?.prs).toEqual([1]);
    expect(r.batch?.dropped).toContainEqual(expect.objectContaining({ number: 2, reason: "checks-failed" }));
    expect(closedPrs).toContain(2);
  });
});
