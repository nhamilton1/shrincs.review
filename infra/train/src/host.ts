// The merge-train daemon on its host (ADR 5098), bundled as app/train.js and run by shrincs-merge-train.service.
// Configuration is /etc/shrincs/train.env (infra/train-host/README.md). GitHub tokens come from broker-train, the
// merge-group verdict from hygiene, the checks from the checker over a Unix socket (it has no network). State goes to
// DynamoDB: a single-writer lock, per-PR states and the cycle history the status API reads.
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { TrainAws, type SqsMessage } from "./aws.ts";
import { CheckOutcome } from "./checks.ts";
import { TrainDynamoState } from "./dynamo-state.ts";
import { TrainGit } from "./git.ts";
import { TrainGitHub } from "./github.ts";
import { causeSummary, flatJsonLogger } from "./log.ts";
import { publish, StatusBook } from "./publish.ts";
import { TrainTokenSource } from "./token-source.ts";
import {
  CheckRunner,
  Mode,
  StateSink,
  Train,
  TrainCheckError,
  TrainConfigService,
  TrainStateError,
  VerdictProvider,
  type CycleReport,
  type PrRecordState,
  type VerdictDecision,
} from "./train.ts";
import { ensureDeps, manifestPaths, materialize } from "./workspace.ts";

const RepoSlug = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/));
const PositiveIntFromString = Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));

export const hostConfig = Config.all({
  mode: Config.schema(Mode, "TRAIN_MODE"),
  contentRepo: Config.schema(RepoSlug, "CONTENT_REPO"),
  taskApiBase: Config.NonEmptyString("TASK_API_BASE"),
  awsRegion: Config.NonEmptyString("AWS_REGION"),
  eventsQueueUrl: Config.NonEmptyString("EVENTS_QUEUE_URL"),
  stateTable: Config.NonEmptyString("STATE_TABLE"),
  statusBucket: Config.NonEmptyString("STATUS_BUCKET"),
  brokerFunctionName: Config.NonEmptyString("BROKER_FUNCTION_NAME"),
  hygieneFunctionName: Config.NonEmptyString("HYGIENE_FUNCTION_NAME"),
  mirrorDir: Config.NonEmptyString("MIRROR_DIR"),
  workDir: Config.NonEmptyString("WORK_DIR"),
  checkerSocket: Config.NonEmptyString("CHECKER_SOCKET"),
  defaultBranch: Config.NonEmptyString("DEFAULT_BRANCH").pipe(Config.withDefault("main")),
  maxBatch: Config.schema(PositiveIntFromString, "MAX_BATCH").pipe(Config.withDefault(100)),
  maxPerHour: Config.schema(PositiveIntFromString, "MAX_PER_HOUR").pipe(Config.withDefault(1200)),
  minGraphqlRemaining: Config.schema(PositiveIntFromString, "MIN_GRAPHQL_REMAINING").pipe(Config.withDefault(3000)),
  scanPageDelayMs: Config.schema(PositiveIntFromString, "SCAN_PAGE_DELAY_MS").pipe(Config.withDefault(1000)),
  holdForQueue: Config.String("HOLD_FOR_GITHUB_QUEUE").pipe(
    Config.map((v) => v.trim().toLowerCase() === "true" || v === "1"),
    Config.withDefault(false),
  ),
  queueStarveMinutes: Config.schema(PositiveIntFromString, "QUEUE_STARVE_MINUTES").pipe(Config.withDefault(20)),
  ignoreHoldInDryRun: Config.String("IGNORE_HOLD_IN_DRY_RUN").pipe(
    Config.map((v) => v.trim().toLowerCase() === "true" || v === "1"),
    Config.withDefault(false),
  ),
  httpsProxy: Config.option(Config.NonEmptyString("HTTPS_PROXY")),
  hostname: Config.NonEmptyString("HOSTNAME").pipe(Config.withDefault("host")),
  gitIdentityName: Config.NonEmptyString("GIT_IDENTITY_NAME").pipe(Config.withDefault("shrincs-review-train[bot]")),
  gitIdentityEmail: Config.NonEmptyString("GIT_IDENTITY_EMAIL").pipe(
    Config.withDefault("shrincs-review-train[bot]@users.noreply.github.com"),
  ),
});

export type HostConfig = Config.Success<typeof hostConfig>;

export const readHostConfig = (env: Record<string, string | undefined>) =>
  hostConfig.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))));

export class CheckerSocketError extends Schema.TaggedError<CheckerSocketError>()(
  "TrainHost.CheckerSocketError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

const CheckerErrorPayload = Schema.Struct({ error: Schema.String });
const decodeCheckOutcome = Schema.decodeUnknownEffect(Schema.fromJsonString(CheckOutcome));
const decodeCheckerError = Schema.decodeUnknownOption(Schema.fromJsonString(CheckerErrorPayload));

/** One request to the checker over its socket: a JSON line out, a JSON line back. */
export const askChecker = Effect.fn("TrainHost.askChecker")(function* (
  socket: string,
  req: { readonly tree: string; readonly context: string | null },
  timeoutMs = 15 * 60_000,
) {
  const line = yield* Effect.callback<string, CheckerSocketError>((resume) => {
    const c = createConnection(socket);
    let buf = "";
    let settled = false;
    const finish = (eff: Effect.Effect<string, CheckerSocketError>) => {
      if (settled) return;
      settled = true;
      resume(eff);
    };
    c.on("connect", () => c.write(`${JSON.stringify(req)}\n`));
    c.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      c.end();
      finish(Effect.succeed(buf.slice(0, nl)));
    });
    c.on("error", (cause) => {
      c.destroy();
      finish(Effect.fail(new CheckerSocketError({ message: `checker socket error: ${cause.message}`, cause })));
    });
    c.on("close", () => {
      finish(Effect.fail(new CheckerSocketError({ message: "checker: connection closed before response" })));
    });
    return Effect.sync(() => {
      settled = true;
      c.destroy();
    });
  }).pipe(
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.flatMap(Option.match({
      onNone: () => Effect.fail(new CheckerSocketError({ message: "checker: timeout" })),
      onSome: Effect.succeed,
    })),
  );

  const errPayload = decodeCheckerError(line);
  if (Option.isSome(errPayload)) {
    return yield* new CheckerSocketError({ message: `checker: ${errPayload.value.error}` });
  }

  return yield* decodeCheckOutcome(line).pipe(
    Effect.mapError((cause) => new CheckerSocketError({ message: "checker: bad answer", cause })),
  );
});

const HygieneVerdictResponse = Schema.Struct({
  verdicts: Schema.optionalKey(Schema.Array(Schema.Struct({
    number: Schema.Number,
    conclusion: Schema.Literals(["success", "failure", "unavailable"]),
    reasons: Schema.Array(Schema.String),
  }))),
});
const decodeHygieneVerdictResponse = Schema.decodeUnknownEffect(HygieneVerdictResponse);

/** hygiene's train.verdict, 10 PRs per synchronous invoke, the chunks in parallel. */
export const hygieneVerdictLayer = (fn: string, repo: string) =>
  Layer.effect(
    VerdictProvider,
    Effect.gen(function* () {
      const aws = yield* TrainAws.Service;

      const evaluate = Effect.fn("TrainHost.hygieneVerdict")(function* (
        prs: ReadonlyArray<{ readonly number: number; readonly head_sha: string }>,
        batchId: string,
      ) {
        const chunks: ReadonlyArray<{ readonly number: number; readonly head_sha: string }>[] = [];
        for (let i = 0; i < prs.length; i += 10) chunks.push(prs.slice(i, i + 10));

        const chunkResults = yield* Effect.forEach(
          chunks.map((chunk, i) => [chunk, i] as const),
          ([chunk, i]) =>
            aws.invoke<unknown>(fn, {
              kind: "train.verdict",
              delivery: `${batchId}-${i}`,
              repo,
              train: { prs: chunk },
            }).pipe(
              Effect.flatMap(decodeHygieneVerdictResponse),
              Effect.map((r) =>
                (r.verdicts ?? []).map((v) => [v.number, { conclusion: v.conclusion, reasons: v.reasons }] as const),
              ),
              Effect.catch((e) =>
                Effect.logWarning("train.verdict-unavailable").pipe(
                  Effect.annotateLogs({ chunk: i, error: String(e).slice(0, 200) }),
                  Effect.as([] as ReadonlyArray<readonly [number, VerdictDecision]>),
                ),
              ),
            ),
          { concurrency: "unbounded" },
        );

        return new Map<number, VerdictDecision>(chunkResults.flat()) as ReadonlyMap<number, VerdictDecision>;
      });

      return VerdictProvider.of({ evaluate });
    }),
  );

const TrainEventSchema = Schema.Struct({
  pr: Schema.optionalKey(Schema.NullOr(Schema.Struct({ number: Schema.optionalKey(Schema.Unknown) }))),
  review: Schema.optionalKey(Schema.NullOr(Schema.Struct({ pr: Schema.optionalKey(Schema.Unknown) }))),
  check: Schema.optionalKey(Schema.NullOr(Schema.Struct({
    pull_requests: Schema.optionalKey(Schema.Unknown),
    head_sha: Schema.optionalKey(Schema.Unknown),
  }))),
});
const decodeTrainEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TrainEventSchema));

/**
 * PR numbers named by train events (NormalizedEvent JSON from webhook-ingest): the PR, a review's PR, a check's PRs,
 * and for checks without PR numbers (fork PRs) the PR whose head is the check's SHA, when the train has seen it.
 */
export function prsFromEvents(
  bodies: readonly string[],
  numberForHead: (sha: string) => number | undefined = () => undefined,
): number[] {
  const out = new Set<number>();
  for (const b of bodies) {
    const parsed = decodeTrainEvent(b);
    if (Option.isNone(parsed)) continue;
    const e = parsed.value;
    if (typeof e.pr?.number === "number") out.add(e.pr.number);
    if (typeof e.review?.pr === "number") out.add(e.review.pr);
    if (Array.isArray(e.check?.pull_requests)) {
      for (const p of e.check.pull_requests) {
        if (typeof p === "number") out.add(p);
      }
    }
    if (typeof e.check?.head_sha === "string") {
      const num = numberForHead(e.check.head_sha);
      if (num !== undefined) out.add(num);
    }
  }
  return [...out].filter((x) => Number.isSafeInteger(x) && x > 0);
}

/** Fresh messages per drain: what this many full receives hold (100), so the refreshes cost what they did. */
export const MAX_RECEIVES = 10;
/** Receives per drain in any case: up to 1,000 messages, the stale ones deleted unread. */
export const MAX_STALE_RECEIVES = 100;
/** Stop receiving after this long, well inside the queue's 60 s visibility timeout. */
const DRAIN_BUDGET_MS = 30_000;
/** Slack for GitHub serving a change a little after its webhook: a message this close to the scan stays fresh. */
export const STALE_MARGIN_MS = 60_000;

/**
 * Drain the events queue. A message sent before `scannedFromMs` (the start of the last complete scan, less
 * STALE_MARGIN_MS) is stale: that scan already read its PR, so it is deleted unread. The rest are fresh: each named PR
 * is refreshed once, then those messages are deleted, so a failed refresh leaves them on the queue (at least once).
 * Receiving stops at a short batch, the time budget, MAX_RECEIVES * 10 fresh messages or MAX_STALE_RECEIVES receives.
 * Only fresh messages cost GraphQL, so a stale backlog drains up to 1,000 a pass for no more than before.
 */
export const drainEvents = Effect.fn("TrainHost.drainEvents")(function* (
  url: string,
  firstWaitSeconds: number,
  scannedFromMs: number,
) {
  const aws = yield* TrainAws.Service;
  const train = yield* Train.Service;
  const startMs = yield* Clock.currentTimeMillis;
  const cutoffMs = scannedFromMs - STALE_MARGIN_MS;
  // A message without SentTimestamp gives NaN, which is never below the cutoff: it counts as fresh.
  const isStale = (m: SqsMessage) => Number(m.Attributes?.SentTimestamp) < cutoffMs;
  const stale: SqsMessage[] = [];
  const msgs: SqsMessage[] = [];
  for (let i = 0; i < MAX_STALE_RECEIVES; i++) {
    const got = (yield* aws.sqsReceive(url, i === 0 ? firstWaitSeconds : 0)).Messages ?? [];
    const fresh = got.filter((m) => !isStale(m));
    stale.push(...got.filter(isStale));
    msgs.push(...fresh);
    if (got.length < 10 || (yield* Clock.currentTimeMillis) - startMs >= DRAIN_BUDGET_MS) break;
    if (msgs.length >= MAX_RECEIVES * 10) break;
  }
  if (!stale.length && !msgs.length) return;
  if (stale.length) yield* aws.sqsDelete(url, stale.map((m) => m.ReceiptHandle));
  const headCache = new Map<string, number | undefined>();
  const bodies = msgs.map((m) => m.Body);
  for (const b of bodies) {
    const parsed = decodeTrainEvent(b);
    if (Option.isSome(parsed) && typeof parsed.value.check?.head_sha === "string") {
      const sha = parsed.value.check.head_sha;
      if (!headCache.has(sha)) {
        headCache.set(sha, Option.getOrUndefined(yield* train.numberForHead(sha)));
      }
    }
  }
  const prs = prsFromEvents(bodies, (sha) => headCache.get(sha));
  if (prs.length) yield* train.refresh(prs);
  if (msgs.length) yield* aws.sqsDelete(url, msgs.map((m) => m.ReceiptHandle));
  const received = stale.length + msgs.length;
  yield* Effect.logInfo("train.events").pipe(
    Effect.annotateLogs({ received, stale: stale.length, fresh: msgs.length, prs: prs.length, deleted: received }),
  );
});

const fetchContextIndex = Effect.fn("TrainHost.fetchContextIndex")(function* (
  taskApiBase: string,
  contextFile: string,
  proxy: Option.Option<string>,
) {
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const r = await fetch(`${taskApiBase}/api/v1/implementer/context-index`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        ...(Option.isSome(proxy) ? { proxy: proxy.value } : {}),
      } as RequestInit);
      if (!r.ok) throw new Error(String(r.status));
      const text = await r.text();
      writeFileSync(contextFile, text);
      chmodSync(contextFile, 0o640);
      return contextFile as string | null;
    },
    catch: (cause) => cause,
  }).pipe(
    Effect.catch(() =>
      Effect.logWarning("train.context-index-unavailable").pipe(Effect.as(null as string | null)),
    ),
  );
});

export class LockLost extends Schema.TaggedError<LockLost>()(
  "Train.LockLost",
  {
    owner: Schema.String,
  },
) {}

/** How often the writer lease is renewed while a cycle runs (the lease is `TrainDynamoState.lock`'s, 300 s). */
export const LOCK_RENEW_EVERY = Duration.seconds(30);

/**
 * Runs `work` while renewing the writer lease every `LOCK_RENEW_EVERY`. A renewal that fails to reach DynamoDB is
 * logged (`train.lock-renew-failed`) and the next one tries again. A renewal DynamoDB refuses means another writer
 * holds the lock: it logs `train.lock-lost` and interrupts `work`, which then fails with `LockLost` (the cycle's push
 * is uninterruptible, so it stops before the push or after it, never inside it).
 */
export const withLockHeartbeat = <A, E, R>(
  renew: Effect.Effect<boolean, TrainStateError>,
  owner: string,
  work: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | LockLost | TrainStateError, R> => {
  const beat = renew.pipe(
    Effect.catchTag("Train.StateError", (e) =>
      Effect.logWarning("train.lock-renew-failed").pipe(
        Effect.annotateLogs({ error: String(e.cause).slice(0, 200) }),
        Effect.as(true),
      ),
    ),
    Effect.flatMap((ok) =>
      ok
        ? Effect.void
        : Effect.logWarning("train.lock-lost").pipe(
            Effect.annotateLogs({ owner }),
            Effect.andThen(Effect.fail(new LockLost({ owner }))),
          ),
    ),
  );
  // First renewal one period after the lock was taken, then one every period: never a second wait on top of `spaced`.
  const heartbeat = beat.pipe(
    Effect.repeat(Schedule.spaced(LOCK_RENEW_EVERY)),
    Effect.delay(LOCK_RENEW_EVERY),
    Effect.andThen(Effect.never),
  );
  return Effect.raceFirst(work, heartbeat);
};

export const runDaemon = (env: Record<string, string | undefined> = process.env) =>
  Effect.gen(function* () {
    const cfg = yield* readHostConfig(env);
    const [owner, name] = cfg.contentRepo.split("/") as [string, string];
    const book = new StatusBook();
    const contextFile = join(cfg.workDir, "implementer-context.json");
    const deps = join(cfg.workDir, "..", "deps");

    const awsLayer = TrainAws.layer({ region: cfg.awsRegion, env });
    const gitLayer = TrainGit.layer(cfg.mirrorDir);
    const tokenLayer = TrainTokenSource.brokerLayer(cfg.brokerFunctionName).pipe(Layer.provide(awsLayer));
    const githubLayer = TrainGitHub.layer({
      proxy: Option.getOrUndefined(cfg.httpsProxy),
    }).pipe(Layer.provide(tokenLayer));
    const dynamoLayer = TrainDynamoState.layer(cfg.stateTable).pipe(Layer.provide(awsLayer));
    const verdictLayer = hygieneVerdictLayer(cfg.hygieneFunctionName, cfg.contentRepo).pipe(Layer.provide(awsLayer));

    const sinkLayer = Layer.effect(
      StateSink,
      Effect.gen(function* () {
        const state = yield* TrainDynamoState.Service;
        return StateSink.of({
          report: Effect.fn("TrainHost.sink.report")(function* (r: CycleReport) {
            book.cycle(r);
            yield* state.report(r);
          }),
          prState: Effect.fn("TrainHost.sink.prState")(function* (
            pr: number,
            st: PrRecordState,
            detail: Record<string, unknown>,
          ) {
            const nowMs = yield* Clock.currentTimeMillis;
            book.set(
              pr,
              {
                state: st as "merged" | "would-merge" | "dropped",
                ...(typeof detail.reason === "string" ? { reason: detail.reason } : {}),
                ...(typeof detail.tip === "string" ? { tip: detail.tip } : {}),
              },
              nowMs,
            );
            yield* state.prState(pr, st, detail);
          }),
        });
      }),
    ).pipe(Layer.provide(dynamoLayer));

    const checkRunnerLayer = Layer.effect(
      CheckRunner,
      Effect.gen(function* () {
        const git = yield* TrainGit.Service;
        return CheckRunner.of({
          run: Effect.fn("TrainHost.checkRunner.run")(function* (batch) {
            return yield* Effect.scoped(
              Effect.gen(function* () {
                const d = yield* ensureDeps(batch.tip, deps, env).pipe(
                  Effect.provideService(TrainGit.Service, git),
                );
                const tree = join(cfg.workDir, `batch-${batch.tip.slice(0, 12)}`);
                // Register cleanup before materializing so a partial or interrupted extraction never leaks on disk.
                yield* Effect.acquireRelease(
                  Effect.succeed(tree),
                  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
                );
                const manifests = yield* manifestPaths(batch.tip).pipe(
                  Effect.provideService(TrainGit.Service, git),
                );
                yield* materialize(cfg.mirrorDir, batch.tip, tree, d, manifests, env);
                const ctx = yield* fetchContextIndex(cfg.taskApiBase, contextFile, cfg.httpsProxy);
                return yield* askChecker(cfg.checkerSocket, { tree, context: ctx });
              }),
            ).pipe(
              Effect.mapError((cause) => new TrainCheckError({ message: String(cause).slice(0, 300), cause })),
            );
          }),
        });
      }),
    ).pipe(Layer.provide(gitLayer));

    const trainConfigLayer = Layer.succeed(TrainConfigService, {
      mode: cfg.mode,
      owner,
      name,
      base: cfg.defaultBranch,
      mirrorDir: cfg.mirrorDir,
      workDir: cfg.workDir,
      maxBatch: cfg.maxBatch,
      maxPerHour: cfg.maxPerHour,
      minGraphqlRemaining: cfg.minGraphqlRemaining,
      parkFile: join(cfg.workDir, "..", "parked.json"),
      closeDropped: cfg.mode === "live",
      allowMissingActionsAfterMs: 10 * 60_000,
      holdForQueue: cfg.holdForQueue,
      queueStarveMs: cfg.queueStarveMinutes * 60_000,
      ignoreHoldInDryRun: cfg.ignoreHoldInDryRun,
      scanPageDelayMs: cfg.scanPageDelayMs,
      identity: { name: cfg.gitIdentityName, email: cfg.gitIdentityEmail },
    });

    const appLayer = Train.layer.pipe(
      Layer.provide(Layer.mergeAll(trainConfigLayer, gitLayer, githubLayer, checkRunnerLayer, sinkLayer, verdictLayer)),
      Layer.provideMerge(Layer.mergeAll(awsLayer, githubLayer, dynamoLayer)),
    );

    yield* Effect.gen(function* () {
      const aws = yield* TrainAws.Service;
      const gh = yield* TrainGitHub.Service;
      const state = yield* TrainDynamoState.Service;
      const train = yield* Train.Service;

      const startMs = yield* Clock.currentTimeMillis;
      const me = `${cfg.hostname}-${process.pid}-${startMs}`;

      yield* train.ensureMirror();
      yield* Effect.logInfo("train.start").pipe(Effect.annotateLogs({ mode: cfg.mode, owner: me }));

      const onePass = Effect.gen(function* () {
        const locked = yield* state.lock(me);
        if (!locked) {
          yield* Effect.logInfo("train.lock-wait");
          yield* state.status({ mode: cfg.mode, waiting: "lock held by another writer" });
          yield* Effect.sleep(Duration.seconds(30));
          return;
        }
        // Renew the DynamoDB writer lease while a long scan or check batch is in flight; losing it stops the cycle.
        const r = yield* withLockHeartbeat(state.lock(me), me, train.cycle());
        const eligible = yield* train.eligibleCount();
        const skips = yield* train.skipCounts();
        const ghStats = yield* gh.stats();

        yield* state.status({
          mode: cfg.mode,
          eligible,
          skips,
          last: { at: r.at, held: r.held, pushed: r.pushed?.prs.length ?? 0, dry_run: r.pushed?.dryRun, ms: r.ms },
          graphql_remaining: ghStats.lastRate?.remaining,
        });

        const nowMs = yield* Clock.currentTimeMillis;
        for (const [num, v] of yield* train.verdicts()) {
          const prev = book.prs.get(num);
          if (!prev || prev.state === "eligible" || prev.state === "skipped") {
            book.set(num, v.ok ? { state: "eligible", head: v.headOid } : { state: "skipped", reason: v.skip }, nowMs);
          }
        }

        const docs = book.documents(
          { mode: cfg.mode, eligible, skips, graphqlRemaining: ghStats.lastRate?.remaining },
          nowMs,
        );
        yield* publish(cfg.statusBucket, docs).pipe(
          Effect.provideService(TrainAws.Service, aws),
          Effect.catchTag(["TrainPublish.Error", "TrainAws.TransportError"], (e) =>
            Effect.logWarning("train.publish-failed").pipe(
              Effect.annotateLogs({ error: String(e).slice(0, 200) }),
            ),
          ),
        );

        yield* Effect.logInfo("train.cycle").pipe(
          Effect.annotateLogs({
            held: r.held,
            candidates: r.candidates,
            pushed: r.pushed?.prs.length ?? 0,
            dropped: r.batch?.dropped.length ?? 0,
            rebuilds: r.batch?.rebuilds ?? 0,
            failures: r.batch?.failures?.slice(0, 12),
            ms: r.ms,
            points: r.graphqlPoints,
          }),
        );

        // Pushed or a full batch waiting: go again at once. Otherwise wait for a wake-up (long poll, 20 s).
        const busy = (r.pushed && !r.pushed.dryRun) || r.candidates >= train.config.maxBatch;
        yield* drainEvents(cfg.eventsQueueUrl, busy ? 0 : 20, yield* train.lastScanAt());
      }).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logError("train.error", cause).pipe(
              Effect.annotateLogs({ error: causeSummary(cause) }),
              // A failed cycle starts its scan over: never retry faster than once a minute.
              Effect.andThen(Effect.sleep(Duration.seconds(60))),
            ),
        ),
      );

      yield* onePass.pipe(Effect.repeat(Schedule.forever));
    }).pipe(Effect.provide(appLayer));
  }).pipe(Effect.provide(Logger.layer([flatJsonLogger])));

/**
 * The log line for a daemon fiber that ended, or undefined when nothing went wrong: it runs forever, and an
 * interruption alone is the SIGINT/SIGTERM stop. Anything else (bad config, a failed layer or mirror setup) is a
 * startup failure the service manager should see.
 */
export const daemonExitLine = (exit: Exit.Exit<unknown, unknown>): Record<string, string> | undefined =>
  Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
    ? { level: "error", msg: "train.startup-failed", cause: causeSummary(exit.cause) }
    : undefined;

if (process.argv[1] && /(?:host\.ts|train\.js)$/.test(process.argv[1])) {
  const fiber = Effect.runFork(runDaemon(process.env));
  fiber.addObserver((exit) => {
    const line = daemonExitLine(exit);
    if (line === undefined) return;
    console.log(JSON.stringify(line));
    process.exit(1);
  });
  const stop = () => {
    void Effect.runPromise(Fiber.interrupt(fiber)).finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

export * as TrainHost from "./host.ts";
