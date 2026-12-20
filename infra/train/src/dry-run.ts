// Local dry run of the merge train (ADR 5098): real candidates and real batches against the live repository,
// read-only, with a personal token (GH_TOKEN) and no AWS. Nothing is pushed. Each cycle appends a line to
// <WORK_DIR>/report.jsonl. Usage:
//   GH_TOKEN=$(gh auth token) bun infra/train/src/dry-run.ts --repo <owner/name> --work /tmp/train --cycles 1 --max-batch 100 [--ignore-hold]
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { runRecordGroupChecks, sanitizeCheckEnv } from "./checks.ts";
import { TrainGit } from "./git.ts";
import { TrainGitHub } from "./github.ts";
import {
  CheckRunner,
  StateSink,
  Train,
  TrainCheckError,
  TrainConfigError,
  TrainConfigService,
  TrainStateError,
  type CycleReport,
} from "./train.ts";
import { TrainTokenSource } from "./token-source.ts";
import { ensureDeps, manifestPaths, materialize } from "./workspace.ts";

const arg = (name: string, d: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : d;
};

const program = Effect.gen(function* () {
  const work = arg("work", "/tmp/merge-train-dry-run");
  const cycles = Number(arg("cycles", "1"));
  // The repository is configuration (ADR 0001): pass it, as CONTENT_REPO is passed to the host.
  const repo = arg("repo", yield* Config.String("CONTENT_REPO").pipe(Config.withDefault("")));
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
    return yield* new TrainConfigError({ message: "--repo owner/name (or CONTENT_REPO) is required" });
  }
  const [owner, name] = repo.split("/") as [string, string];
  const token = yield* Config.Redacted("GH_TOKEN").pipe(
    Effect.mapError(() => new TrainConfigError({ message: "GH_TOKEN is required (gh auth token)" })),
  );
  mkdirSync(work, { recursive: true });

  const mirrorDir = join(work, "mirror.git");
  const contextFile = join(work, "implementer-context.json");
  const reportFile = join(work, "report.jsonl");

  const gitLayer = TrainGit.layer(mirrorDir);
  const githubLayer = TrainGitHub.layer().pipe(
    Layer.provide(TrainTokenSource.envLayer(token)),
  );

  const checkRunnerLayer = Layer.effect(
    CheckRunner,
    Effect.gen(function* () {
      const git = yield* TrainGit.Service;
      return CheckRunner.of({
        run: Effect.fn("DryRun.checkRunner.run")(function* (batch) {
          // Strip operator credentials (GH_TOKEN, AWS_*, SSH_AUTH_SOCK) before invoking bun/git/tar on PR-derived trees.
          const safeEnv = sanitizeCheckEnv(process.env);
          const deps = yield* ensureDeps(batch.tip, join(work, "deps"), safeEnv).pipe(
            Effect.provideService(TrainGit.Service, git),
            Effect.mapError((cause) => new TrainCheckError({ message: String(cause), cause })),
          );
          const tree = join(work, "work", "batch");
          const manifests = yield* manifestPaths(batch.tip).pipe(
            Effect.provideService(TrainGit.Service, git),
            Effect.mapError((cause) => new TrainCheckError({ message: String(cause), cause })),
          );
          yield* materialize(mirrorDir, batch.tip, tree, deps, manifests, safeEnv).pipe(
            Effect.mapError((cause) => new TrainCheckError({ message: String(cause), cause })),
          );
          // ci.yml: the public index, else shape-only checks.
          const ctx = yield* Effect.tryPromise({
            try: async (signal) => {
              const r = await fetch("https://shrincs.review/api/v1/implementer/context-index", {
                signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
              });
              if (!r.ok) return null;
              writeFileSync(contextFile, await r.text());
              return contextFile as string | null;
            },
            catch: () => null,
          }).pipe(Effect.catch(() => Effect.succeed(null as string | null)));
          return yield* runRecordGroupChecks(tree, safeEnv, ctx);
        }),
      });
    }),
  ).pipe(Layer.provide(gitLayer));

  const sinkLayer = Layer.succeed(
    StateSink,
    StateSink.of({
      report: (r: CycleReport) =>
        Effect.try({
          try: () => appendFileSync(reportFile, `${JSON.stringify(r)}\n`),
          catch: (cause) => new TrainStateError({ operation: "dryRun.report", cause }),
        }),
      prState: () => Effect.void,
    }),
  );

  const configLayer = Layer.succeed(TrainConfigService, {
    mode: "dry-run",
    owner,
    name,
    base: "main",
    mirrorDir,
    workDir: join(work, "work"),
    maxBatch: Number(arg("max-batch", "100")),
    identity: { name: "shrincs-review-train[bot]", email: "shrincs-review-train[bot]@users.noreply.github.com" },
    ignoreHoldInDryRun: process.argv.includes("--ignore-hold"),
  });

  const appLayer = Train.layer.pipe(
    Layer.provide(Layer.mergeAll(configLayer, gitLayer, githubLayer, checkRunnerLayer, sinkLayer)),
    Layer.provideMerge(githubLayer),
  );

  yield* Effect.gen(function* () {
    const train = yield* Train.Service;
    const gh = yield* TrainGitHub.Service;
    yield* train.ensureMirror();
    for (let i = 0; i < cycles; i++) {
      const r = yield* train.cycle();
      const b = r.batch;
      const stats = yield* gh.stats();
      console.log(JSON.stringify({
        cycle: i + 1,
        candidates: r.candidates,
        held: r.held,
        eligible_open: yield* train.eligibleCount(),
        skips: yield* train.skipCounts(),
        would_push: r.pushed?.prs.length ?? 0,
        dropped: b?.dropped.map((d) => `${d.number}:${d.reason}`),
        checks: b?.checks,
        rebuilds: b?.rebuilds,
        ms: r.ms,
        graphql_points: r.graphqlPoints,
        rate_remaining: stats.lastRate?.remaining,
      }));
    }
  }).pipe(Effect.provide(appLayer));
});

await Effect.runPromise(program);
