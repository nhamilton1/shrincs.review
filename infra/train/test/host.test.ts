import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AwsConditionalCheckFailed, AwsFunctionError, AwsRequestError, timeoutFor, TrainAws } from "../src/aws.ts";
import { checkRequest, MAX_CHECKER_REQUEST_BYTES, serve } from "../src/checker-main.ts";
import { DEFAULT_STEP_TIMEOUT_MS } from "../src/checks.ts";
import { TrainDynamoState } from "../src/dynamo-state.ts";
import {
  askChecker,
  beginStatusCycle,
  CheckerSocketError,
  daemonExitLine,
  DEFAULT_CHECKER_TIMEOUT_MS,
  drainEvents,
  failStatusCycle,
  HOLD_RECHECK_MS,
  holdBackoffMs,
  hydrateStatusFromState,
  hygieneVerdictLayer,
  initialStatusFreshness,
  LOCK_RENEW_EVERY,
  LockLost,
  makeDaemonPass,
  makeMissingGateBackstop,
  makeStatusContext,
  MAX_CHECKER_RESPONSE_BYTES,
  MAX_RECEIVES,
  MAX_STALE_RECEIVES,
  MISSING_GATE_BACKSTOP_CONCURRENCY,
  prsFromEvents,
  pruneStatusBook,
  publishFreshCycle,
  publishStatusHeartbeat,
  readHostConfig,
  readReleaseInfo,
  releaseLockOnExit,
  resolveMissingGateFunctionName,
  runMonitoredCycle,
  STALE_MARGIN_MS,
  STATUS_STALLED_AFTER_MS,
  statusFreshnessFields,
  syncStatusBookVerdicts,
  trainPrGateEvent,
  VERDICT_CONCURRENCY,
  withEventCoalescer,
  withLockHeartbeat,
  writeContextFileAtomic,
} from "../src/host.ts";
import { GitVersionError, MIN_GIT_VERSION, TrainGit, isGitVersionSupported, parseGitVersion } from "../src/git.ts";
import { StatusBook } from "../src/publish.ts";
import {
  batchLogEvents,
  CAUSE_SUMMARY_MAX,
  causeSummary,
  flatJsonLogger,
  LOG_ERROR_THROTTLE_MS,
  LOG_FLUSH_EVERY,
  makeCloudWatchLogBuffer,
  MAX_LOG_BATCH_BYTES,
  MAX_LOG_BUFFER,
  MAX_LOG_ENTRY_BYTES,
  truncateUtf8,
  withCloudWatchLogs,
} from "../src/log.ts";
import { GitHubGraphQLError, type TrainGitHub } from "../src/github.ts";
import { Train, TrainStateError, VerdictProvider } from "../src/train.ts";

const dir = mkdtempSync(join(tmpdir(), "train-host-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("host helpers (ADR 5098)", () => {
  it("reads the env contract and refuses a bad mode or non-positive int", async () => {
    const env = {
      TRAIN_MODE: "dry-run",
      CONTENT_REPO: "o/r",
      TASK_API_BASE: "https://x",
      AWS_REGION: "us-east-1",
      EVENTS_QUEUE_URL: "q",
      STATE_TABLE: "t",
      STATUS_BUCKET: "s",
      BROKER_FUNCTION_NAME: "b",
      HYGIENE_FUNCTION_NAME: "h",
      MIRROR_DIR: "m",
      WORK_DIR: "w",
      CHECKER_SOCKET: "s",
    };
    const cfg = await Effect.runPromise(readHostConfig(env));
    expect(cfg.mode).toBe("dry-run");
    expect(cfg.maxBatch).toBe(100);
    expect(Option.isNone(cfg.logGroup)).toBe(true);

    const badMode = await Effect.runPromiseExit(readHostConfig({ ...env, TRAIN_MODE: "yolo" }));
    expect(Exit.isFailure(badMode)).toBe(true);

    const missingFn = await Effect.runPromiseExit(readHostConfig({ ...env, HYGIENE_FUNCTION_NAME: "" }));
    expect(Exit.isFailure(missingFn)).toBe(true);
    if (Exit.isFailure(missingFn)) {
      expect(String(missingFn.cause)).toMatch(/HYGIENE_FUNCTION_NAME/);
    }

    const badInt = await Effect.runPromiseExit(readHostConfig({ ...env, MAX_BATCH: "0" }));
    expect(Exit.isFailure(badInt)).toBe(true);

    const upperBool = await Effect.runPromise(readHostConfig({ ...env, IGNORE_HOLD_IN_DRY_RUN: "TRUE", HTTPS_PROXY: "", LOG_GROUP: "" }));
    expect(upperBool.ignoreHoldInDryRun).toBe(true);
    expect(Option.isNone(upperBool.logGroup)).toBe(true);

    const withLogGroup = await Effect.runPromise(readHostConfig({ ...env, LOG_GROUP: "/shrincs-review/merge-train" }));
    expect(Option.getOrUndefined(withLogGroup.logGroup)).toBe("/shrincs-review/merge-train");
    expect(Option.isNone(cfg.releaseFile)).toBe(true);

    const withRelease = await Effect.runPromise(readHostConfig({ ...env, RELEASE_FILE: "/opt/shrincs-train/current/release.json" }));
    expect(Option.getOrUndefined(withRelease.releaseFile)).toBe("/opt/shrincs-train/current/release.json");
  });

  it("reads the installed release from release.json and ignores a missing or malformed file", () => {
    const rel = join(dir, "release.json");
    writeFileSync(rel, JSON.stringify({ schema: "shrincs-merge-train-release/1", version: "ab18cd1a", git_commit: "a".repeat(40) }));
    expect(readReleaseInfo(rel)).toEqual({ version: "ab18cd1a", commit: "a".repeat(40) });
    for (const bad of ["not json", "{}", JSON.stringify({ version: "v1", commit: "abc1234" }), JSON.stringify({ version: "../x", git_commit: "a".repeat(40) }), JSON.stringify({ version: "v1", git_commit: "xyz" })]) {
      writeFileSync(rel, bad);
      expect(readReleaseInfo(rel), bad).toBeUndefined();
    }
    expect(readReleaseInfo(join(dir, "missing.json"))).toBeUndefined();
  });

  it("backs off GitHub rechecks while held, ignoring dry-run-only holds", () => {
    expect(holdBackoffMs("github-queue-has-3-entries")).toBe(HOLD_RECHECK_MS);
    expect(holdBackoffMs("github-queue-entry-waiting-25-min")).toBe(HOLD_RECHECK_MS);
    expect(holdBackoffMs("graphql-budget-low-2000")).toBe(HOLD_RECHECK_MS);
    expect(holdBackoffMs("github-queue-has-2-entries (ignored: dry-run)")).toBe(0);
    expect(holdBackoffMs(undefined)).toBe(0);
  });

  it("gives Lambda invokes and SQS long polls their own timeouts", () => {
    expect(timeoutFor("https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/h/invocations")).toBe(330_000);
    expect(timeoutFor("https://sqs.us-east-1.amazonaws.com/")).toBe(40_000);
    expect(timeoutFor("https://dynamodb.us-east-1.amazonaws.com/")).toBe(30_000);
  });

  it("takes PR numbers from train events, ignoring junk and tolerating null fields", () => {
    expect(prsFromEvents([JSON.stringify({ pr: { number: 5 }, check: null }), JSON.stringify({ check: { pull_requests: [7, "x", -1] } }), "not json", JSON.stringify({ push: {} })]).sort()).toEqual([5, 7]);
    // Reviews, checks on fork PRs by head SHA, and fork-PR check external_id (`pr:<n>`) even before head is known.
    const byHead = (sha: string) => (sha === "a".repeat(40) ? 11 : undefined);
    expect(
      prsFromEvents(
        [
          JSON.stringify({ review: { pr: 9 } }),
          JSON.stringify({ check: { pull_requests: [], head_sha: "a".repeat(40) } }),
          JSON.stringify({ check: { head_sha: "b".repeat(40) } }),
          JSON.stringify({ check: { pull_requests: [], head_sha: "c".repeat(40), external_id: "pr:99780" } }),
          JSON.stringify({ check: { pull_requests: [], head_sha: "d".repeat(40), external_id: "merge-group" } }),
          JSON.stringify({ check: { pull_requests: [], head_sha: "e".repeat(40), external_id: "pr:0" } }),
          JSON.stringify({ check: { pull_requests: [], head_sha: "f".repeat(40), external_id: "pr:-7" } }),
          JSON.stringify({ check: { pull_requests: [], head_sha: "0".repeat(40), external_id: "pr:abc" } }),
        ],
        byHead,
      ).sort((a, b) => a - b),
    ).toEqual([9, 11, 99780]);
  });

  it("the lock is a conditional put: free, expired, or already ours", async () => {
    const calls: unknown[] = [];
    let fail = false;
    const awsLayer = TrainAws.testLayer({
      ddb: (op, p) =>
        Effect.gen(function* () {
          calls.push([op, p]);
          if (fail) {
            return yield* new AwsConditionalCheckFailed({ target: "DynamoDB_20120810.PutItem", body: "held" });
          }
          return {} as never;
        }),
    });

    const layer = TrainDynamoState.layer("tbl").pipe(
      Layer.provide(awsLayer),
      Layer.merge(TestClock.layer()),
    );

    const { first, second } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const st = yield* TrainDynamoState.Service;
        const first = yield* st.lock("me");
        fail = true;
        const second = yield* st.lock("me");
        return { first, second };
      }).pipe(Effect.provide(layer)),
    );

    expect(first).toBe(true);
    expect(JSON.stringify(calls[0])).toContain("attribute_not_exists(pk) OR #o = :me OR #u < :now");
    expect(second).toBe(false);
  });

  it("the lock release is a conditional delete that only frees our own lease", async () => {
    const calls: [string, unknown][] = [];
    let fail = false;
    const awsLayer = TrainAws.testLayer({
      ddb: (op, p) =>
        Effect.gen(function* () {
          calls.push([op, p]);
          if (fail) {
            return yield* new AwsConditionalCheckFailed({ target: "DynamoDB_20120810.DeleteItem", body: "not ours" });
          }
          return {} as never;
        }),
    });
    const { first, second } = await Effect.runPromise(
      Effect.gen(function* () {
        const st = yield* TrainDynamoState.Service;
        const first = yield* st.release("host-1-100");
        fail = true;
        const second = yield* st.release("host-1-100");
        return { first, second };
      }).pipe(Effect.provide(TrainDynamoState.layer("tbl").pipe(Layer.provide(awsLayer)))),
    );
    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(calls[0]).toEqual([
      "DeleteItem",
      {
        TableName: "tbl",
        Key: { pk: { S: "lock" }, sk: { S: "writer" } },
        ConditionExpression: "#o = :me",
        ExpressionAttributeNames: { "#o": "owner" },
        ExpressionAttributeValues: { ":me": { S: "host-1-100" } },
      },
    ]);
  });

  describe("releasing the writer lock on shutdown", () => {
    // 2026-12-24: every restart left the old process's lease standing, and the new one waited about 4.5 minutes.
    it("releases our lock after the interrupted loop has stopped", async () => {
      const events: string[] = [];
      const state = {
        release: (owner: string) => Effect.sync(() => (events.push(`release:${owner}`), true)),
      };
      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          const loop = Effect.never.pipe(Effect.ensuring(Effect.sync(() => void events.push("loop-stopped"))));
          const fiber = yield* Effect.forkChild(releaseLockOnExit(state, "host-1-100", loop));
          yield* Effect.yieldNow;
          expect(events).toEqual([]);
          yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        }),
      );
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(events).toEqual(["loop-stopped", "release:host-1-100"]);
    });

    it("a failed release is logged, not a startup failure", async () => {
      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          const state = {
            release: () => Effect.fail(new TrainStateError({ operation: "dynamo.release", cause: "timeout" })),
          };
          const fiber = yield* Effect.forkChild(releaseLockOnExit(state, "me", Effect.never));
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        }),
      );
      expect(daemonExitLine(exit)).toBeUndefined();
    });
  });

  it("asks hygiene 10 PRs at a time and treats a failed chunk as unavailable (absent)", async () => {
    const sent: number[][] = [];
    const awsLayer = TrainAws.testLayer({
      invoke: (_fn, payload) =>
        Effect.gen(function* () {
          const req = payload as { train: { prs: { number: number }[] } };
          const nums = req.train.prs.map((p) => p.number);
          sent.push(nums);
          if (nums.includes(21)) {
            return yield* new AwsRequestError({ service: "lambda", target: "invoke:h", status: 500, body: "ServiceException" });
          }
          return { verdicts: nums.map((n) => ({ number: n, conclusion: "success", reasons: ["ok"] })) } as never;
        }),
    });

    const prs = Array.from({ length: 25 }, (_, i) => ({ number: i + 1, head_sha: "a".repeat(40) }));
    const v = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* VerdictProvider;
        return yield* provider.evaluate(prs, "train-x");
      }).pipe(Effect.provide(hygieneVerdictLayer("h", "o/r").pipe(Layer.provide(awsLayer)))),
    );
    expect(sent.map((s) => s.length)).toEqual([10, 10, 5]);
    expect(v.size).toBe(20);
    expect(v.has(21)).toBe(false);
  });

  describe("the writer-lease heartbeat", () => {
    it("renews the lease every 30 s while the cycle runs, not every 60 s", async () => {
      const renewals: number[] = [];
      const counts = await Effect.runPromise(
        Effect.gen(function* () {
          const renew = Effect.gen(function* () {
            renewals.push(yield* Clock.currentTimeMillis);
            return true;
          });
          const fiber = yield* Effect.forkChild(withLockHeartbeat(renew, "me", Effect.sleep(Duration.seconds(100)).pipe(Effect.as("done"))));
          const counts: number[] = [];
          for (let i = 0; i < 3; i++) {
            yield* TestClock.adjust(LOCK_RENEW_EVERY);
            counts.push(renewals.length);
          }
          yield* TestClock.adjust(Duration.seconds(10));
          expect(yield* Fiber.join(fiber)).toBe("done");
          return counts;
        }).pipe(Effect.provide(TestClock.layer())),
      );
      expect(counts).toEqual([1, 2, 3]);
      expect(renewals).toEqual([30_000, 60_000, 90_000]);
    });

    it("keeps going when a renewal cannot reach DynamoDB", async () => {
      let calls = 0;
      const renew = Effect.suspend(() =>
        ++calls === 1 ? Effect.fail(new TrainStateError({ operation: "dynamo.lock", cause: "timeout" })) : Effect.succeed(true),
      );
      const out = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(withLockHeartbeat(renew, "me", Effect.sleep(Duration.seconds(70)).pipe(Effect.as("done"))));
          yield* TestClock.adjust(Duration.seconds(70));
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestClock.layer())),
      );
      expect(out).toBe("done");
      expect(calls).toBe(2);
    });

    it("stops the cycle with Train.LockLost when another writer has the lock, before it reaches the push", async () => {
      let pushed = false;
      let calls = 0;
      const renew = Effect.sync(() => ++calls < 2);
      const logs: string[] = [];
      const capture = Logger.make(({ message }) => void logs.push(Array.isArray(message) ? message.join(" ") : String(message)));
      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          const cycle = Effect.sleep(Duration.minutes(5)).pipe(Effect.andThen(Effect.sync(() => void (pushed = true))));
          const fiber = yield* Effect.forkChild(Effect.exit(withLockHeartbeat(renew, "me", cycle)));
          yield* TestClock.adjust(Duration.seconds(60));
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([capture])))),
      );
      expect(Exit.isFailure(exit) && Result.getOrUndefined(Cause.findError(exit.cause))).toMatchObject({ _tag: "Train.LockLost", owner: "me" });
      expect(pushed).toBe(false);
      expect(logs).toContain("train.lock-lost");
    });
  });

  describe("log lines", () => {
    it("summarise a cause on one line: failures as Tag: message, defects, interruptions; bounded", () => {
      const cause = Cause.fromReasons<unknown>([
        Cause.makeFailReason(new TrainStateError({ operation: "dynamo.lock", cause: "x" })),
        Cause.makeFailReason(new CheckerSocketError({ message: "checker:\n timeout" })),
        Cause.makeDieReason(new TypeError("boom")),
        Cause.makeInterruptReason(1),
        Cause.makeInterruptReason(2),
      ]);
      expect(causeSummary(cause)).toBe("Train.StateError; TrainHost.CheckerSocketError: checker: timeout; defect TypeError: boom; interrupted x2");
      expect(causeSummary(Cause.fail("x".repeat(900)))).toHaveLength(CAUSE_SUMMARY_MAX);
      expect(causeSummary(Cause.empty)).toBe("");
    });

    it("add a cause field only when the log has a cause, keeping msg and the annotations", async () => {
      const lines: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            yield* Effect.logInfo("train.cycle").pipe(Effect.annotateLogs({ held: "x" }));
            yield* Effect.logError("train.error", Cause.fail(new LockLost({ owner: "me" }))).pipe(Effect.annotateLogs({ error: "e" }));
          }).pipe(Effect.provide(Logger.layer([flatJsonLogger]))),
        );
      } finally {
        spy.mockRestore();
      }
      expect(lines.map((l) => JSON.parse(l))).toEqual([
        { level: "info", msg: "train.cycle", held: "x" },
        { level: "error", msg: "train.error", error: "e", cause: "Train.LockLost" },
      ]);
    });

    it("report a daemon that stopped on a failure as train.startup-failed, but not a SIGTERM interrupt", async () => {
      const failed = await Effect.runPromiseExit(readHostConfig({}));
      expect(daemonExitLine(failed)).toMatchObject({ level: "error", msg: "train.startup-failed", cause: expect.stringMatching(/TRAIN_MODE/) });
      expect(daemonExitLine(Exit.interrupt(1))).toBeUndefined();
      expect(daemonExitLine(Exit.succeed(undefined))).toBeUndefined();
    });
  });

  it("checker accepts only WORK_DIR/batch-<sha12> real directories and CONTEXT_DIR/implementer-context.json (SEC-03)", () => {
    const work = join(dir, "work");
    const contextDir = join(dir, "context");
    mkdirSync(join(work, "batch-0123456789ab"), { recursive: true });
    mkdirSync(contextDir, { recursive: true });
    mkdirSync(join(work, "batch-current"), { recursive: true });
    const ok = checkRequest(
      JSON.stringify({ tree: join(work, "batch-0123456789ab"), context: join(contextDir, "implementer-context.json") }),
      work,
      contextDir,
    );
    const okCurrent = checkRequest(
      JSON.stringify({ tree: join(work, "batch-current"), context: join(contextDir, "implementer-context.json") }),
      work,
      contextDir,
    );
    expect(Result.isSuccess(okCurrent)).toBe(true);
    expect(Result.isSuccess(ok)).toBe(true);
    if (Result.isSuccess(ok)) {
      expect(ok.success).toMatchObject({ context: join(contextDir, "implementer-context.json") });
    }
    // Default contextDir resolves to sibling `../context`.
    const okDefault = checkRequest(
      JSON.stringify({ tree: join(work, "batch-0123456789ab"), context: join(contextDir, "implementer-context.json") }),
      work,
    );
    expect(Result.isSuccess(okDefault)).toBe(true);

    // Symlink at WORK_DIR/batch-<sha12> is rejected.
    const symlinkTarget = join(dir, "real-target");
    mkdirSync(symlinkTarget, { recursive: true });
    symlinkSync(symlinkTarget, join(work, "batch-fedcba987654"));
    const symRes = checkRequest(JSON.stringify({ tree: join(work, "batch-fedcba987654"), context: null }), work, contextDir);
    expect(Result.isFailure(symRes)).toBe(true);

    for (const bad of [
      { tree: "/etc" },
      { tree: join(work, "../work/batch-0123456789ab/..") },
      { tree: join(work, "batch-x") },
      { tree: join(work, "batch-0123456789ab"), context: "/etc/shadow" },
      // Context in WORK_DIR is no longer accepted: must live in read-only CONTEXT_DIR.
      { tree: join(work, "batch-0123456789ab"), context: join(work, "implementer-context.json") },
    ]) {
      const res = checkRequest(JSON.stringify(bad), work, contextDir);
      expect(Result.isFailure(res), JSON.stringify(bad)).toBe(true);
    }
  });

  it("checker reads the optional seed mode: absent runs every step, run and skip pass through, anything else is refused", () => {
    const work = join(dir, "work");
    mkdirSync(join(work, "batch-current"), { recursive: true });
    const tree = join(work, "batch-current");
    const seedOf = (req: Record<string, unknown>) => {
      const r = checkRequest(JSON.stringify({ tree, context: null, ...req }), work);
      return Result.isSuccess(r) ? r.success.seed : "refused";
    };
    expect(seedOf({})).toBe("run");
    expect(seedOf({ seed: "run" })).toBe("run");
    expect(seedOf({ seed: "skip" })).toBe("skip");
    expect(seedOf({ seed: "graph" })).toBe("refused");
    expect(seedOf({ seed: true })).toBe("refused");
  });

  it("writeContextFileAtomic stages in 0700 stagingDir, sets 0640, and replaces symlinks without following them (SEC-03)", () => {
    const staging = join(dir, "ctx-staging");
    const contextDir = join(dir, "ctx-ro");
    const contextFile = join(contextDir, "implementer-context.json");
    const victim = join(dir, "victim.txt");
    mkdirSync(contextDir, { recursive: true });
    writeFileSync(victim, "ORIGINAL", { mode: 0o600 });
    symlinkSync(victim, contextFile);

    writeContextFileAtomic(staging, contextFile, "{\"ok\":true}");

    expect(lstatSync(contextFile).isSymbolicLink()).toBe(false);
    expect(readFileSync(contextFile, "utf8")).toBe("{\"ok\":true}");
    expect(statSync(contextFile).mode & 0o777).toBe(0o640);
    expect(statSync(staging).mode & 0o777).toBe(0o700);
    // Victim was neither clobbered nor chmodded.
    expect(readFileSync(victim, "utf8")).toBe("ORIGINAL");
    expect(statSync(victim).mode & 0o777).toBe(0o600);
  });

  it("talks to the checker over a Unix socket, caps response/request buffers, and fails fast on EOF, error JSON, or overflow", async () => {
    const sock = join(dir, "c.sock");
    const server = createServer((c) => c.on("data", () => c.end(JSON.stringify({ ok: true, steps: [{ name: "validate", ok: true, code: 0, ms: 1, tail: "" }] }) + "\n")));
    await new Promise<void>((r) => server.listen(sock, r));
    const res = await Effect.runPromise(askChecker(sock, { tree: "t", context: null }));
    expect(res).toMatchObject({ ok: true });
    server.close();

    const eofSock = join(dir, "eof.sock");
    const eofServer = createServer((c) => c.on("data", () => c.end()));
    await new Promise<void>((r) => eofServer.listen(eofSock, r));
    const eofExit = await Effect.runPromiseExit(askChecker(eofSock, { tree: "t", context: null }));
    expect(Exit.isFailure(eofExit)).toBe(true);
    eofServer.close();

    const errSock = join(dir, "err.sock");
    const errServer = createServer((c) => c.on("data", () => c.end(JSON.stringify({ error: "busy" }) + "\n")));
    await new Promise<void>((r) => errServer.listen(errSock, r));
    const errExit = await Effect.runPromiseExit(askChecker(errSock, { tree: "t", context: null }));
    expect(Exit.isFailure(errExit)).toBe(true);
    if (Exit.isFailure(errExit)) expect(String(errExit.cause)).toMatch(/busy/);
    errServer.close();

    // Response exceeding MAX_CHECKER_RESPONSE_BYTES destroys the socket and fails.
    const bigSock = join(dir, "big.sock");
    const bigServer = createServer((c) => {
      c.on("error", () => {});
      c.on("data", () => {
        c.write("x".repeat(MAX_CHECKER_RESPONSE_BYTES + 1024));
      });
    });
    await new Promise<void>((r) => bigServer.listen(bigSock, r));
    const bigExit = await Effect.runPromiseExit(askChecker(bigSock, { tree: "t", context: null }, 5_000));
    expect(Exit.isFailure(bigExit)).toBe(true);
    if (Exit.isFailure(bigExit)) expect(String(bigExit.cause)).toMatch(/exceeded maximum size/);
    bigServer.close();

    // Checker server destroys client socket when request exceeds MAX_CHECKER_REQUEST_BYTES (64 KiB).
    const srvSock = join(dir, "srv-cap.sock");
    const work = join(dir, "work-cap");
    mkdirSync(work, { recursive: true });
    const srv = serve(srvSock, work, {});
    await new Promise<void>((r) => srv.once("listening", r));
    const closed = await new Promise<boolean>((resolveClose) => {
      const client = createConnection(srvSock);
      let gotData = false;
      client.on("data", () => {
        gotData = true;
      });
      client.on("error", () => {});
      client.on("close", () => resolveClose(!gotData));
      client.on("connect", () => {
        client.write("a".repeat(MAX_CHECKER_REQUEST_BYTES + 1024));
      });
    });
    expect(closed).toBe(true);
    srv.close();
  });

  it("train-host install.sh, systemd unit, and train.nft enforce SEC-03 and SEC-04 isolation invariants", () => {
    const trainHost = join(import.meta.dirname, "../../train-host");
    const installSh = readFileSync(join(trainHost, "install.sh"), "utf8");
    const checkerUnit = readFileSync(join(trainHost, "systemd/shrincs-train-checker.service"), "utf8");
    const nft = readFileSync(join(trainHost, "train.nft"), "utf8");

    // SEC-03: private 0700 staging, 0750 work (not 2770), 0750 read-only context.
    expect(installSh).toMatch(/install -d -o "\$TRAIN_USER" -g "\$TRAIN_USER" -m 0700 "\$DATA_DIR\/staging"/);
    expect(installSh).toMatch(/install -d -o "\$TRAIN_USER" -g "\$WORK_GROUP" -m 0750 "\$DATA_DIR\/work"/);
    expect(installSh).toMatch(/install -d -o "\$TRAIN_USER" -g "\$WORK_GROUP" -m 0750 "\$DATA_DIR\/context"/);
    expect(installSh).not.toMatch(/2770 "\$DATA_DIR\/work"/);

    // SEC-03 + SEC-04 in checker systemd unit.
    expect(checkerUnit).toMatch(/^PrivateNetwork=yes$/m);
    expect(checkerUnit).toMatch(/^Environment=CONTEXT_DIR=\/var\/lib\/shrincs-train\/context$/m);
    expect(checkerUnit).toMatch(/^Environment=SHRINCS_VITEST_CACHE_DIR=\/var\/lib\/shrincs-validate\/vitest-cache$/m);
    expect(checkerUnit).toMatch(/^Environment=VITEST_FS_MODULE_CACHE_PATH=\/var\/lib\/shrincs-validate\/vitest-cache\/fs-module-cache$/m);
    expect(checkerUnit).toMatch(/^ReadOnlyPaths=[^\n]*\/var\/lib\/shrincs-train\/work\b/m);
    expect(checkerUnit).toMatch(/^ReadOnlyPaths=[^\n]*\/var\/lib\/shrincs-train\/context\b/m);
    expect(checkerUnit).toMatch(/^InaccessiblePaths=[^\n]*\/var\/lib\/shrincs-train\/staging/m);
    expect(checkerUnit).not.toMatch(/^ReadWritePaths=[^\n]*\/var\/lib\/shrincs-train\/(staging|context|work)/m);

    // SEC-04: nftables rejects ALL IP traffic (including loopback) for shrincs-validate; IPC uses AF_UNIX.
    expect(nft).toMatch(/meta skuid "shrincs-validate" counter reject/);
    expect(nft).not.toMatch(/oifname != "lo"/);
  });

  describe("draining the events queue", () => {
    // The last complete scan started at SCAN; a message sent more than STALE_MARGIN_MS before it is stale.
    const SCAN = 1_000_000_000;
    const OLD = SCAN - STALE_MARGIN_MS - 1;
    const NEW = SCAN - STALE_MARGIN_MS;
    const msg = (id: string, pr: number, sentMs?: number) => ({
      MessageId: id,
      ReceiptHandle: `rh-${id}`,
      Body: JSON.stringify({ pr: { number: pr } }),
      ...(sentMs === undefined ? {} : { Attributes: { SentTimestamp: String(sentMs) } }),
    });
    const batch = (tag: string, prs: readonly number[], sentMs?: number) => prs.map((n, i) => msg(`${tag}${i}`, n, sentMs));
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

    const run = (opts: {
      readonly receive: (call: number) => Effect.Effect<readonly ReturnType<typeof msg>[]>;
      readonly refreshFails?: boolean;
      readonly scannedFromMs?: number;
      readonly ackOnly?: boolean;
      readonly firstWaitSeconds?: number;
    }) => {
      const waits: number[] = [];
      const deletes: string[][] = [];
      const refreshes: number[][] = [];
      const order: string[] = [];
      const logs: Record<string, unknown>[] = [];
      const capture = Logger.make(({ message, fiber }) => {
        const text = Array.isArray(message) ? message.join(" ") : String(message);
        if (text === "train.events") logs.push({ ...fiber.getRef(References.CurrentLogAnnotations) });
      });
      const aws = TrainAws.testLayer({
        sqsReceive: (_url, wait = 20) =>
          Effect.gen(function* () {
            waits.push(wait);
            return { Messages: yield* opts.receive(waits.length - 1) };
          }),
        sqsDelete: (_url, receipts) => Effect.sync(() => void (deletes.push([...receipts]), order.push("delete"))),
      });
      const train = Layer.succeed(Train.Service, {
        refresh: (numbers: readonly number[]) =>
          opts.refreshFails
            ? Effect.fail(new GitHubGraphQLError({ message: "boom" }))
            : Effect.sync(() => (refreshes.push([...numbers]), order.push("refresh"), new Map())),
        numberForHead: () => Effect.succeed(Option.none()),
      } as unknown as Train.Interface);
      const exit = Effect.runPromiseExit(
        drainEvents("q", opts.firstWaitSeconds ?? 20, opts.scannedFromMs ?? 0, opts.ackOnly ? { ackOnly: true } : {}).pipe(
          Effect.provide(Layer.mergeAll(aws, train, TestClock.layer(), Logger.layer([capture]))),
        ),
      );
      return exit.then((exit) => ({ exit, waits, deletes, refreshes, order, logs }));
    };

    it("deletes stale messages without refreshing their PRs, and refreshes the fresh ones before deleting them", async () => {
      const batches = [[...batch("old", [1, 2, 3], OLD), ...batch("new", [4, 5], NEW), msg("unstamped", 6)]];
      const r = await run({ receive: (i) => Effect.succeed(batches[i] ?? []), scannedFromMs: SCAN });
      expect(Exit.isSuccess(r.exit)).toBe(true);
      expect(r.refreshes.map((p) => [...p].sort((a, b) => a - b))).toEqual([[4, 5, 6]]);
      expect(r.deletes).toEqual([["rh-old0", "rh-old1", "rh-old2"], ["rh-new0", "rh-new1", "rh-unstamped"]]);
      expect(r.order).toEqual(["delete", "refresh", "delete"]);
      expect(r.logs).toEqual([{ received: 6, stale: 3, fresh: 3, prs: 3, deleted: 6 }]);
    });

    it("coalesces and acknowledges fresh wake-ups without refreshing PRs during a hold cooldown", async () => {
      const batches = [[...batch("old", [1], OLD), ...batch("new", [4, 5], NEW)]];
      const r = await run({ receive: (i) => Effect.succeed(batches[i] ?? []), scannedFromMs: SCAN, ackOnly: true });
      expect(Exit.isSuccess(r.exit)).toBe(true);
      expect(r.refreshes).toEqual([]);
      expect(r.deletes.flat().sort()).toEqual(["rh-new0", "rh-new1", "rh-old0"]);
      expect(r.logs).toEqual([{ received: 3, stale: 1, fresh: 2, prs: 0, deleted: 3, coalesced: true }]);
    });

    it("keeps receiving past MAX_RECEIVES while every batch is full and stale, up to MAX_STALE_RECEIVES", async () => {
      const r = await run({ receive: (i) => Effect.succeed(batch(`r${i}-`, range(1, 10), OLD)), scannedFromMs: SCAN });
      expect(Exit.isSuccess(r.exit)).toBe(true);
      expect(r.waits.length).toBe(MAX_STALE_RECEIVES);
      expect(r.refreshes).toEqual([]);
      expect(r.deletes.flat().length).toBe(MAX_STALE_RECEIVES * 10);
    });

    it("in a mixed backlog keeps receiving full batches until it holds MAX_RECEIVES * 10 fresh messages", async () => {
      // Each batch: 7 stale, 3 fresh (PRs 3i+1..3i+3). 100 fresh are in hand after the 34th receive.
      const r = await run({
        receive: (i) => Effect.succeed([...batch(`o${i}-`, range(1, 7), OLD), ...batch(`n${i}-`, range(3 * i + 1, 3 * i + 3), NEW)]),
        scannedFromMs: SCAN,
      });
      expect(r.waits.length).toBe(34);
      expect(r.refreshes.flat().length).toBe(102);
      expect(r.deletes.flat().length).toBe(340);
    });

    it("keeps receiving past a short poll (<10) until an empty poll, draining trailing stale batches too", async () => {
      const batches = [batch("a", range(1, 10), OLD), batch("b", [7, 8], NEW), batch("c", range(1, 10), OLD)];
      const r = await run({ receive: (i) => Effect.succeed(batches[i] ?? []), scannedFromMs: SCAN });
      expect(r.waits).toEqual([20, 0, 0, 0]);
      expect(r.refreshes).toEqual([[7, 8]]);
      expect(r.deletes.flat().length).toBe(22);
    });

    it("receives until an empty poll, refreshes each PR once, then deletes every receipt", async () => {
      const batches = [batch("a", range(1, 10)), batch("b", range(5, 14)), batch("c", [1, 2, 3])];
      const r = await run({ receive: (i) => Effect.succeed(batches[i] ?? []) });
      expect(Exit.isSuccess(r.exit)).toBe(true);
      expect(r.waits).toEqual([20, 0, 0, 0]);
      expect(r.refreshes.length).toBe(1);
      expect([...r.refreshes[0]!].sort((a, b) => a - b)).toEqual(range(1, 14));
      // One sqsDelete with all 23 receipts; it splits them into DeleteMessageBatch calls of 10 (aws.test.ts).
      expect(r.deletes).toEqual([batches.flat().map((m) => m.ReceiptHandle)]);
    });

    it("continues past initial short poll (<10) when firstWaitSeconds is 0 until empty", async () => {
      const batches = [batch("a", [1, 2, 3], NEW), batch("b", [4, 5], NEW)];
      const r = await run({ receive: (i) => Effect.succeed(batches[i] ?? []), scannedFromMs: SCAN, firstWaitSeconds: 0 });
      expect(Exit.isSuccess(r.exit)).toBe(true);
      expect(r.waits).toEqual([0, 0, 0]);
      expect(r.refreshes.map((p) => [...p].sort((a, b) => a - b))).toEqual([[1, 2, 3, 4, 5]]);
      expect(r.deletes.flat().length).toBe(5);
    });

    it("ackOnly drains more than MAX_RECEIVES * 10 fresh messages (up to MAX_STALE_RECEIVES * 10) without refreshing", async () => {
      const r = await run({
        receive: (i) => Effect.succeed(batch(`f${i}-`, range(1, 10), NEW)),
        scannedFromMs: SCAN,
        ackOnly: true,
      });
      expect(Exit.isSuccess(r.exit)).toBe(true);
      expect(r.waits.length).toBe(MAX_STALE_RECEIVES);
      expect(r.refreshes).toEqual([]);
      expect(r.deletes.flat().length).toBe(MAX_STALE_RECEIVES * 10);
      expect(r.logs).toEqual([
        {
          received: MAX_STALE_RECEIVES * 10,
          stale: 0,
          fresh: MAX_STALE_RECEIVES * 10,
          prs: 0,
          deleted: MAX_STALE_RECEIVES * 10,
          coalesced: true,
        },
      ]);
    });

    it("stops after MAX_RECEIVES full batches", async () => {
      const r = await run({ receive: (i) => Effect.succeed(batch(`r${i}-`, range(1, 10))) });
      expect(Exit.isSuccess(r.exit)).toBe(true);
      expect(r.waits.length).toBe(MAX_RECEIVES);
      expect(r.deletes.flat().length).toBe(MAX_RECEIVES * 10);
    });

    it("stops early once 30 s have passed since the drain started", async () => {
      const r = await run({
        receive: (i) => TestClock.adjust(Duration.seconds(20)).pipe(Effect.as(batch(`r${i}-`, range(1, 10)))),
      });
      expect(Exit.isSuccess(r.exit)).toBe(true);
      expect(r.waits.length).toBe(2);
      expect(r.deletes.flat().length).toBe(20);
    });

    it("leaves the messages on the queue when the refresh fails", async () => {
      const r = await run({ receive: (i) => Effect.succeed(i === 0 ? batch("a", [1, 2]) : []), refreshFails: true });
      expect(Exit.isFailure(r.exit)).toBe(true);
      expect(r.deletes).toEqual([]);
    });
  });

  describe("withEventCoalescer and lock-gated passes", () => {
    const mkMsg = (id: string, pr: number) => ({
      MessageId: id,
      ReceiptHandle: `rh-${id}`,
      Body: JSON.stringify({ pr: { number: pr } }),
    });

    it("acks events during delayed work, recovers from SQS errors with 5 s backoff, and interrupts cleanly on exit", async () => {
      let receiveCalls = 0;
      const deleted: string[] = [];
      const warnings: string[] = [];
      const capture = Logger.make(({ message }) => {
        const text = Array.isArray(message) ? message.join(" ") : String(message);
        if (text === "train.events-coalesce-failed") warnings.push(text);
      });
      const aws = TrainAws.testLayer({
        sqsReceive: (_url, wait = 20) =>
          Effect.gen(function* () {
            const call = ++receiveCalls;
            if (call === 1) {
              return yield* new AwsRequestError({
                service: "sqs",
                target: "AmazonSQS.ReceiveMessage",
                status: 500,
                body: "transient",
              });
            }
            if (call === 2) {
              return { Messages: [mkMsg("m1", 101), mkMsg("m2", 102)] };
            }
            yield* Effect.sleep(Duration.seconds(wait));
            return { Messages: [] };
          }),
        sqsDelete: (_url, receipts) => Effect.sync(() => void deleted.push(...receipts)),
      });
      const trainStub = {
        lastScanAt: () => Effect.succeed(1_000),
        refresh: () => Effect.die(new Error("ackOnly must never call refresh")),
        numberForHead: () => Effect.succeed(Option.none()),
      } as unknown as Train.Interface;

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            withEventCoalescer("q", trainStub, Effect.sleep(Duration.seconds(12)).pipe(Effect.as("done"))),
          );
          // First attempt fails immediately; 5 s backoff before second receive succeeds.
          yield* TestClock.adjust(Duration.seconds(4));
          expect(receiveCalls).toBe(1);
          expect(deleted).toEqual([]);
          yield* TestClock.adjust(Duration.seconds(2));
          expect(deleted).toEqual(["rh-m1", "rh-m2"]);
          // Finish work and verify coalescer stops receiving after work exits.
          yield* TestClock.adjust(Duration.seconds(6));
          const out = yield* Fiber.join(fiber);
          const callsAtExit = receiveCalls;
          yield* TestClock.adjust(Duration.seconds(60));
          expect(receiveCalls).toBe(callsAtExit);
          return out;
        }).pipe(
          Effect.provide(
            Layer.mergeAll(aws, Layer.succeed(Train.Service, trainStub), TestClock.layer(), Logger.layer([capture])),
          ),
        ),
      );
      expect(result).toBe("done");
      expect(warnings).toEqual(["train.events-coalesce-failed"]);
    });

    it("does not touch SQS when !locked in makeDaemonPass", async () => {
      let sqsCalls = 0;
      const statusCalls: unknown[] = [];
      const aws = TrainAws.testLayer({
        sqsReceive: () => Effect.sync(() => {
          sqsCalls++;
          return { Messages: [] };
        }),
        sqsDelete: () => Effect.sync(() => void sqsCalls++),
      });
      const trainStub = {
        lastScanAt: () => Effect.succeed(0),
        cycle: () => Effect.die(new Error("cycle must not run without lock")),
      } as unknown as Train.Interface;
      const stateStub = {
        lock: () => Effect.succeed(false),
        status: (doc: Record<string, unknown>) => Effect.sync(() => void statusCalls.push(doc)),
      } as unknown as TrainDynamoState.Interface;
      const ghStub = { stats: () => Effect.succeed({ lastRate: undefined }) } as unknown as TrainGitHub.Interface;

      await Effect.runPromise(
        Effect.gen(function* () {
          const lockHeld = yield* Ref.make(true);
          const book = new StatusBook();
          const statusCtx = yield* makeStatusContext({
            book,
            mode: "dry-run",
            publishDocs: () => Effect.void,
            lockHeld,
          });
          const pass = makeDaemonPass({
            mode: "dry-run",
            eventsQueueUrl: "q",
            gh: ghStub,
            state: stateStub,
            train: trainStub,
            book,
            statusCtx,
            lockHeld,
            me: "host-1",
          });
          const fiber = yield* Effect.forkChild(pass);
          yield* TestClock.adjust(Duration.seconds(30));
          yield* Fiber.join(fiber);
          expect(yield* Ref.get(lockHeld)).toBe(false);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              aws,
              Layer.succeed(Train.Service, trainStub),
              TestClock.layer(),
              Logger.layer([Logger.make(() => {})]),
            ),
          ),
        ),
      );
      expect(sqsCalls).toBe(0);
      expect(statusCalls).toEqual([{ mode: "dry-run", waiting: "lock held by another writer" }]);
    });

    it("coalesces SQS during a locked cycle and interrupts coalescing before post-cycle drain", async () => {
      const timeline: string[] = [];
      let cycleDone = false;
      let receiveNum = 0;
      const aws = TrainAws.testLayer({
        sqsReceive: (_url, wait = 20) =>
          Effect.gen(function* () {
            const n = ++receiveNum;
            if (!cycleDone && n === 1) {
              timeline.push("coalesce-receive");
              return { Messages: [mkMsg("during", 55)] };
            }
            if (!cycleDone) {
              yield* Effect.sleep(Duration.seconds(wait));
              return { Messages: [] };
            }
            timeline.push(`post-cycle-receive(wait=${wait})`);
            return { Messages: [] };
          }),
        sqsDelete: (_url, receipts) => Effect.sync(() => void timeline.push(`delete:${receipts.join(",")}`)),
      });
      const trainStub = {
        config: { maxBatch: 100 },
        lastScanAt: () => Effect.succeed(1_000),
        cycle: () =>
          Effect.gen(function* () {
            timeline.push("cycle-start");
            yield* Effect.sleep(Duration.seconds(5));
            cycleDone = true;
            timeline.push("cycle-end");
            return { at: "2026-12-21T00:00:00Z", candidates: 1, ms: 5000, graphqlPoints: 10 };
          }),
        eligibleCount: () => Effect.succeed(0),
        skipCounts: () => Effect.succeed({}),
        verdicts: () => Effect.succeed([]),
        refresh: () => Effect.succeed(new Map()),
        numberForHead: () => Effect.succeed(Option.none()),
      } as unknown as Train.Interface;
      const stateStub = {
        lock: () => Effect.succeed(true),
        status: () => Effect.void,
      } as unknown as TrainDynamoState.Interface;
      const ghStub = { stats: () => Effect.succeed({ lastRate: { remaining: 4000 } }) } as unknown as TrainGitHub.Interface;

      await Effect.runPromise(
        Effect.gen(function* () {
          const lockHeld = yield* Ref.make(false);
          const book = new StatusBook();
          const statusCtx = yield* makeStatusContext({
            book,
            mode: "dry-run",
            publishDocs: () => Effect.void,
            lockHeld,
          });
          const pass = makeDaemonPass({
            mode: "dry-run",
            eventsQueueUrl: "q",
            gh: ghStub,
            state: stateStub,
            train: trainStub,
            book,
            statusCtx,
            lockHeld,
            me: "host-1",
          });
          const fiber = yield* Effect.forkChild(pass);
          yield* TestClock.adjust(Duration.seconds(5));
          yield* Fiber.join(fiber);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              aws,
              Layer.succeed(Train.Service, trainStub),
              TestClock.layer(),
              Logger.layer([Logger.make(() => {})]),
            ),
          ),
        ),
      );

      expect(timeline).toContain("coalesce-receive");
      expect(timeline).toContain("delete:rh-during");
      expect(timeline.indexOf("delete:rh-during")).toBeLessThan(timeline.indexOf("cycle-end"));
      expect(timeline[timeline.length - 1]).toBe("post-cycle-receive(wait=20)");
    });
  });

  describe("CloudWatch Logs sink", () => {
    it("bounds the ring buffer at MAX_LOG_BUFFER, truncates oversized UTF-8 entries to 64 KiB, and batches to 200 KiB", () => {
      const buf = makeCloudWatchLogBuffer();
      for (let i = 0; i < MAX_LOG_BUFFER + 25; i++) {
        buf.push({ timestamp: 1_000 + i, message: `msg-${i}` });
      }
      expect(buf.size()).toBe(MAX_LOG_BUFFER);
      const drained = buf.drain();
      expect(drained).toHaveLength(MAX_LOG_BUFFER);
      expect(drained[0]!.message).toBe("msg-25");
      expect(drained[drained.length - 1]!.message).toBe(`msg-${MAX_LOG_BUFFER + 24}`);
      expect(buf.size()).toBe(0);

      // Multi-byte UTF-8 truncation respects exact byte budget with no invalid replacement characters.
      const wide = "é".repeat(MAX_LOG_ENTRY_BYTES);
      const truncated = truncateUtf8(wide, MAX_LOG_ENTRY_BYTES);
      expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(MAX_LOG_ENTRY_BYTES);
      expect(truncated.endsWith("...")).toBe(true);
      expect(truncated.includes("\uFFFD")).toBe(false);

      // batchLogEvents sorts chronologically and splits at MAX_LOG_BATCH_BYTES.
      const chunk = "a".repeat(60 * 1024);
      const batches = batchLogEvents([
        { timestamp: 300, message: chunk },
        { timestamp: 100, message: chunk },
        { timestamp: 400, message: chunk },
        { timestamp: 200, message: chunk },
      ]);
      expect(batches).toHaveLength(2);
      expect(batches[0]!.map((e) => e.timestamp)).toEqual([100, 200, 300]);
      expect(batches[1]!.map((e) => e.timestamp)).toEqual([400]);
      for (const b of batches) {
        const total = b.reduce((acc, e) => acc + Buffer.byteLength(e.message, "utf8") + 26, 0);
        expect(total).toBeLessThanOrEqual(MAX_LOG_BATCH_BYTES);
      }
    });

    it("creates the stream once, batches & flushes on cadence + shutdown, and mirrors flat JSON to stdout", async () => {
      const calls: { service: string; host: string; target: string; version: string; payload: unknown }[] = [];
      const stdout: string[] = [];
      const aws = TrainAws.testLayer({
        region: "us-east-1",
        json: (service, host, target, version, payload) =>
          Effect.sync(() => {
            calls.push({ service, host, target, version, payload });
            return {} as never;
          }),
      });

      const out = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            withCloudWatchLogs(
              {
                logGroup: "/shrincs-review/merge-train",
                logStream: "host:1*a",
                writeStdout: (line) => void stdout.push(line),
              },
              Effect.gen(function* () {
                yield* Effect.logInfo("train.start").pipe(Effect.annotateLogs({ mode: "live" }));
                yield* Effect.sleep(Duration.seconds(6));
                yield* Effect.logInfo("train.cycle").pipe(Effect.annotateLogs({ pushed: 2 }));
                return "ok";
              }),
            ),
          );
          yield* TestClock.adjust(LOG_FLUSH_EVERY);
          yield* TestClock.adjust(Duration.seconds(1));
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(Layer.mergeAll(aws, TestClock.layer()))),
      );

      expect(out).toBe("ok");
      expect(stdout.map((l) => JSON.parse(l))).toEqual([
        { level: "info", msg: "train.start", mode: "live" },
        { level: "info", msg: "train.cycle", pushed: 2 },
      ]);
      expect(calls.map((c) => c.target)).toEqual([
        "Logs_20140328.CreateLogStream",
        "Logs_20140328.PutLogEvents",
        "Logs_20140328.PutLogEvents",
      ]);
      expect(calls[0]).toMatchObject({
        service: "logs",
        host: "logs.us-east-1.amazonaws.com",
        version: "1.1",
        payload: { logGroupName: "/shrincs-review/merge-train", logStreamName: "host-1-a" },
      });
      const sentMsgs = calls
        .filter((c) => c.target === "Logs_20140328.PutLogEvents")
        .flatMap((c) => (c.payload as { logEvents: { message: string }[] }).logEvents.map((e) => JSON.parse(e.message).msg));
      expect(sentMsgs).toEqual(["train.start", "train.cycle"]);
    });

    it("ignores ResourceAlreadyExistsException and tolerates PutLogEvents errors with throttled stderr without recursing", async () => {
      const targets: string[] = [];
      const stderr: string[] = [];
      const stdout: string[] = [];
      let putCount = 0;
      const aws = TrainAws.testLayer({
        json: (_service, _host, target) => {
          targets.push(target);
          if (target === "Logs_20140328.CreateLogStream") {
            return Effect.fail(
              new AwsRequestError({
                service: "logs",
                target,
                status: 400,
                body: JSON.stringify({ __type: "ResourceAlreadyExistsException", message: "exists" }),
              }),
            );
          }
          putCount++;
          return Effect.fail(
            new AwsRequestError({
              service: "logs",
              target,
              status: 500,
              body: "ServiceUnavailableException",
            }),
          );
        },
      });

      const out = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            withCloudWatchLogs(
              {
                logGroup: "/shrincs-review/merge-train",
                logStream: "existing-stream",
                writeStdout: (line) => void stdout.push(line),
                onError: (line) => void stderr.push(line),
              },
              Effect.gen(function* () {
                yield* Effect.logInfo("train.one");
                yield* Effect.sleep(Duration.seconds(6));
                yield* Effect.logInfo("train.two");
                yield* Effect.sleep(Duration.seconds(5));
                yield* Effect.sleep(Duration.millis(LOG_ERROR_THROTTLE_MS));
                yield* Effect.logInfo("train.three");
                return "survived";
              }),
            ),
          );
          yield* TestClock.adjust(LOG_FLUSH_EVERY);
          yield* TestClock.adjust(Duration.seconds(1));
          yield* TestClock.adjust(LOG_FLUSH_EVERY);
          yield* TestClock.adjust(Duration.millis(LOG_ERROR_THROTTLE_MS));
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(Layer.mergeAll(aws, TestClock.layer()))),
      );

      expect(out).toBe("survived");
      // Stream creation attempted once despite ResourceAlreadyExistsException; PutLogEvents still attempted.
      expect(targets.filter((t) => t === "Logs_20140328.CreateLogStream")).toHaveLength(1);
      expect(putCount).toBe(3);
      // Errors never recurse into Effect logging (only the 3 daemon logs on stdout).
      expect(stdout).toHaveLength(3);
      // First failure reported, second within 60 s throttled, third after 60 s reported.
      expect(stderr).toHaveLength(2);
      expect(JSON.parse(stderr[0]!)).toMatchObject({
        level: "warn",
        msg: "train.cloudwatch-logs-failed",
        op: "PutLogEvents",
        log_group: "/shrincs-review/merge-train",
      });
    });

    it("flushes buffered events cleanly when the daemon fiber is interrupted", async () => {
      const sent: string[] = [];
      const aws = TrainAws.testLayer({
        json: (_service, _host, target, _version, payload) =>
          Effect.sync(() => {
            if (target === "Logs_20140328.PutLogEvents") {
              for (const ev of (payload as { logEvents: { message: string }[] }).logEvents) {
                sent.push(JSON.parse(ev.message).msg);
              }
            }
            return {} as never;
          }),
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            withCloudWatchLogs(
              {
                logGroup: "/shrincs-review/merge-train",
                logStream: "interrupt-stream",
                writeStdout: () => {},
              },
              Effect.gen(function* () {
                yield* Effect.logInfo("train.before-stop");
                yield* Effect.never;
              }),
            ),
          );
          yield* TestClock.adjust(Duration.seconds(1));
          expect(sent).toEqual([]);
          yield* Fiber.interrupt(fiber);
          expect(sent).toEqual(["train.before-stop"]);
        }).pipe(Effect.provide(Layer.mergeAll(aws, TestClock.layer()))),
      );
    });
  });

  it("hygieneVerdictLayer deduplicates repeated (number, head_sha) entries before invoking hygiene", async () => {
    const sent: number[][] = [];
    const awsLayer = TrainAws.testLayer({
      invoke: (_fn, payload) =>
        Effect.sync(() => {
          const req = payload as { train: { prs: { number: number }[] } };
          const nums = req.train.prs.map((p) => p.number);
          sent.push(nums);
          return { verdicts: nums.map((n) => ({ number: n, conclusion: "success", reasons: ["ok"] })) } as never;
        }),
    });
    const sha = "a".repeat(40);
    const v = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* VerdictProvider;
        return yield* provider.evaluate(
          [
            { number: 1, head_sha: sha },
            { number: 2, head_sha: sha },
            { number: 1, head_sha: sha },
          ],
          "train-dedup",
        );
      }).pipe(Effect.provide(hygieneVerdictLayer("h", "o/r").pipe(Layer.provide(awsLayer)))),
    );
    expect(sent).toEqual([[1, 2]]);
    expect(v.size).toBe(2);
  });

  it("hygieneVerdictLayer bounds parallel Lambda invocations to VERDICT_CONCURRENCY and retries transient FunctionError", async () => {
    let active = 0;
    let peak = 0;
    const attempts = new Map<number, number>();
    const awsLayer = TrainAws.testLayer({
      invoke: (_fn, payload) =>
        Effect.gen(function* () {
          const req = payload as { train: { prs: { number: number }[] } };
          const nums = req.train.prs.map((p) => p.number);
          const first = nums[0]!;
          active++;
          peak = Math.max(peak, active);
          try {
            yield* Effect.sleep(Duration.millis(10));
            const n = (attempts.get(first) ?? 0) + 1;
            attempts.set(first, n);
            if (first === 1 && n === 1) {
              return yield* new AwsFunctionError({ functionName: "h", errorType: "Unhandled" });
            }
            return { verdicts: nums.map((num) => ({ number: num, conclusion: "success", reasons: ["ok"] })) } as never;
          } finally {
            active--;
          }
        }),
    });

    const prs = Array.from({ length: 250 }, (_, i) => ({ number: i + 1, head_sha: "a".repeat(40) }));
    const v = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* VerdictProvider;
        const fiber = yield* Effect.forkChild(provider.evaluate(prs, "train-bounded"));
        for (let i = 0; i < 40; i++) {
          yield* TestClock.adjust(Duration.millis(200));
        }
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), hygieneVerdictLayer("h", "o/r").pipe(Layer.provide(awsLayer))))),
    );
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(VERDICT_CONCURRENCY);
    expect(attempts.get(1)).toBe(2);
    expect(v.size).toBe(250);
  });

  it("hygieneVerdictLayer waits out a throttled invoke instead of leaving its chunk unavailable (2026-12-24)", async () => {
    let calls = 0;
    const awsLayer = TrainAws.testLayer({
      invoke: (_fn, payload) =>
        Effect.gen(function* () {
          calls++;
          if (calls <= 2) {
            return yield* new AwsRequestError({ service: "lambda", target: "invoke:h", status: 429, body: "TooManyRequestsException" });
          }
          const nums = (payload as { train: { prs: { number: number }[] } }).train.prs.map((p) => p.number);
          return { verdicts: nums.map((num) => ({ number: num, conclusion: "success", reasons: ["ok"] })) } as never;
        }),
    });
    const v = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* VerdictProvider;
        const fiber = yield* Effect.forkChild(provider.evaluate([{ number: 1, head_sha: "a".repeat(40) }], "train-throttled"));
        for (let i = 0; i < 20; i++) yield* TestClock.adjust(Duration.seconds(1));
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), hygieneVerdictLayer("h", "o/r").pipe(Layer.provide(awsLayer))))),
    );
    expect(calls).toBe(3);
    expect(v.get(1)?.conclusion).toBe("success");
  });

  it("pruneStatusBook drops closed open-PR entries, expired final states, and entries above maxEntries", () => {
    const book = new StatusBook();
    const now = Date.parse("2026-12-17T12:00:00Z");
    const dayMs = 24 * 3600_000;
    book.set(1, { state: "eligible", head: "a".repeat(40) }, now - 1000);
    book.set(2, { state: "skipped", reason: "gate-pending" }, now - 1000);
    book.set(3, { state: "eligible", head: "b".repeat(40) }, now - 1000); // closed externally
    book.set(4, { state: "merged", tip: "c".repeat(40) }, now - dayMs - 1); // expired (>24h)
    book.set(5, { state: "dropped", reason: "conflict" }, now - 1000); // fresh final state

    const removed = pruneStatusBook(book, new Set([1, 2]), now);
    expect(removed).toBe(2);
    expect([...book.prs.keys()].sort((a, b) => a - b)).toEqual([1, 2, 5]);

    // Hard cap evicts oldest entries when exceeded
    const capped = pruneStatusBook(book, new Set([1, 2]), now, 2);
    expect(capped).toBe(1);
    expect([...book.prs.keys()]).toEqual([2, 5]);
  });

  it("syncStatusBookVerdicts publishes checked_at and waiting: true without overwriting final states (#100431)", () => {
    const book = new StatusBook();
    const checkedMs = Date.parse("2026-12-19T16:40:00Z");
    const finishedMs = Date.parse("2026-12-19T16:50:00Z");
    book.set(4, { state: "merged", tip: "d".repeat(40) }, checkedMs);

    const active = syncStatusBookVerdicts(
      book,
      [
        [1, { ok: true, number: 1, headOid: "a".repeat(40), title: "t", gateAt: "2026-12-19T16:39:00Z", checkedAtMs: checkedMs }],
        [2, { ok: false, number: 2, skip: "gate-missing", checkedAtMs: checkedMs }],
        [3, { ok: false, number: 3, skip: "draft", checkedAtMs: checkedMs }],
        [4, { ok: true, number: 4, headOid: "b".repeat(40), title: "t", gateAt: "2026-12-19T16:39:00Z", checkedAtMs: finishedMs }],
      ],
      finishedMs,
    );

    expect([...active].sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    expect(book.prs.get(1)).toEqual({
      state: "eligible",
      head: "a".repeat(40),
      checked_at: "2026-12-19T16:40:00.000Z",
      at: "2026-12-19T16:50:00.000Z",
    });
    expect(book.prs.get(2)).toEqual({
      state: "skipped",
      reason: "gate-missing",
      waiting: true,
      checked_at: "2026-12-19T16:40:00.000Z",
      at: "2026-12-19T16:50:00.000Z",
    });
    expect(book.prs.get(3)).toEqual({
      state: "skipped",
      reason: "draft",
      checked_at: "2026-12-19T16:40:00.000Z",
      at: "2026-12-19T16:50:00.000Z",
    });
    expect(book.prs.get(3)?.waiting).toBeUndefined();
    // Final state is preserved.
    expect(book.prs.get(4)).toEqual({
      state: "merged",
      tip: "d".repeat(40),
      at: "2026-12-19T16:40:00.000Z",
    });
  });

  describe("status stall threshold and retry-cycle failure clarity (2026-12-25)", () => {
    it("waits 60 minutes before reporting stalled and reports cycle_elapsed_ms while running", () => {
      expect(STATUS_STALLED_AFTER_MS).toBe(60 * 60_000);
      const t0 = Date.parse("2026-12-25T17:21:49.000Z");
      const running = beginStatusCycle(initialStatusFreshness(), t0);

      // At 45 minutes (a 1,000-PR batch cycle), an active heartbeating cycle is not stalled.
      const at45m = statusFreshnessFields(running, t0 + 45 * 60_000);
      expect(at45m).toMatchObject({
        cycle_in_progress: true,
        cycle_elapsed_ms: 45 * 60_000,
        stalled: false,
        last_failure: null,
        previous_failure: null,
      });

      // Genuine hangs past 60 minutes are flagged as stalled.
      const at60m = statusFreshnessFields(running, t0 + 60 * 60_000);
      expect(at60m).toMatchObject({
        cycle_in_progress: true,
        cycle_elapsed_ms: 60 * 60_000,
        stalled: true,
      });
    });

    it("clears sticky last_failure into previous_failure when a retry cycle starts, and clears both on success", async () => {
      const tSuccess = Date.parse("2026-12-25T16:45:41.000Z");
      const tFailStart = Date.parse("2026-12-25T17:20:40.000Z");
      const tFailEnd = Date.parse("2026-12-25T17:20:49.000Z");
      const tRetryStart = Date.parse("2026-12-25T17:21:49.000Z");
      const tRetryEnd = tRetryStart + 25 * 60_000;

      const published: Record<string, Record<string, unknown>>[] = [];
      const book = new StatusBook();
      const fields = { mode: "live", eligible: 50, skips: {}, graphqlRemaining: 4000 };
      const release = { version: "ab18cd1a", commit: "a".repeat(40) };

      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(tSuccess);
          const ctx = yield* makeStatusContext({
            book,
            mode: "live",
            publishDocs: (docs) =>
              Effect.sync(() => void published.push(JSON.parse(JSON.stringify(docs)) as Record<string, Record<string, unknown>>)),
            release,
          });

          // 1. Healthy baseline cycle succeeds.
          expect(yield* publishFreshCycle(ctx, tSuccess - 60_000, tSuccess, fields)).toBe(true);

          // 2. Subsequent cycle fails (e.g. transient GraphQL error at 17:20:49Z).
          yield* TestClock.setTime(tFailStart);
          const failExit = yield* runMonitoredCycle(
            ctx,
            tFailStart,
            Effect.gen(function* () {
              yield* TestClock.adjust(Duration.millis(tFailEnd - tFailStart));
              return yield* Effect.fail(new Error("transient graphql"));
            }),
          );
          expect(Exit.isFailure(failExit)).toBe(true);
          const failedDoc = published.at(-1)!["status.json"]!;
          expect(failedDoc).toMatchObject({
            release,
            cycle_in_progress: false,
            cycle_elapsed_ms: null,
            stalled: false,
            stale: true,
            last_failure: {
              at: new Date(tFailEnd).toISOString(),
              started_at: new Date(tFailStart).toISOString(),
              error: "cycle_error",
            },
            previous_failure: null,
          });

          // 3. New retry cycle starts at 17:21:49Z and runs for 25 minutes: last_failure clears immediately,
          //    previous_failure preserves the earlier failure context, and stalled stays false.
          yield* TestClock.setTime(tRetryStart);
          const retryFiber = yield* Effect.forkChild(
            runMonitoredCycle(ctx, tRetryStart, Effect.sleep(Duration.minutes(25)).pipe(Effect.as("ok"))),
          );
          yield* Effect.yieldNow;
          const retryStartDoc = published.at(-1)!["status.json"]!;
          expect(retryStartDoc).toMatchObject({
            cycle_in_progress: true,
            cycle_elapsed_ms: 0,
            stalled: false,
            stale: true,
            last_failure: null,
            previous_failure: {
              at: new Date(tFailEnd).toISOString(),
              started_at: new Date(tFailStart).toISOString(),
              error: "cycle_error",
            },
          });

          yield* TestClock.adjust(Duration.minutes(20));
          const midRetryDoc = published.at(-1)!["status.json"]!;
          expect(midRetryDoc).toMatchObject({
            cycle_in_progress: true,
            cycle_elapsed_ms: 20 * 60_000,
            stalled: false,
            stale: true,
            last_failure: null,
            previous_failure: {
              at: new Date(tFailEnd).toISOString(),
              started_at: new Date(tFailStart).toISOString(),
              error: "cycle_error",
            },
          });

          yield* TestClock.adjust(Duration.minutes(5));
          const retryExit = yield* Fiber.join(retryFiber);
          expect(Exit.isSuccess(retryExit)).toBe(true);

          // 4. Fresh publish after the retry succeeds clears both last_failure and previous_failure.
          yield* TestClock.setTime(tRetryEnd);
          expect(yield* publishFreshCycle(ctx, tRetryStart, tRetryEnd, fields)).toBe(true);
          const freshDoc = published.at(-1)!["status.json"]!;
          expect(freshDoc).toMatchObject({
            release,
            cycle_in_progress: false,
            cycle_elapsed_ms: null,
            stalled: false,
            stale: false,
            last_success_at: new Date(tRetryEnd).toISOString(),
            last_failure: null,
            previous_failure: null,
            last_publish_failure: null,
          });
        }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([Logger.make(() => {})])))),
      );
    });

    it("preserves previous_failure across an unfailed restart of beginStatusCycle and replaces it on a new failure", () => {
      const t0 = Date.parse("2026-12-25T17:20:40.000Z");
      const t1 = t0 + 9_000;
      const t2 = t1 + 60_000;
      const t3 = t2 + 120_000;
      const t4 = t3 + 15_000;

      const failed1 = failStatusCycle(initialStatusFreshness(), t0, t1, "cycle_error");
      const retry1 = beginStatusCycle(failed1, t2);
      const retry2 = beginStatusCycle(retry1, t3);
      expect(statusFreshnessFields(retry2, t3 + 5_000)).toMatchObject({
        last_failure: null,
        previous_failure: {
          at: new Date(t1).toISOString(),
          started_at: new Date(t0).toISOString(),
          error: "cycle_error",
        },
      });

      const failed2 = failStatusCycle(retry2, t3, t4, "state_error");
      expect(statusFreshnessFields(failed2, t4)).toMatchObject({
        last_failure: {
          at: new Date(t4).toISOString(),
          started_at: new Date(t3).toISOString(),
          error: "state_error",
        },
        previous_failure: null,
      });
    });
  });

  describe("startup Git >= 2.38 version probe (#165953)", () => {
    it("parses standard, Apple, Windows, and prerelease git --version strings and compares against 2.38", () => {
      expect(MIN_GIT_VERSION).toEqual({ major: 2, minor: 38 });
      expect(parseGitVersion("git version 2.43.0\n")).toEqual({ major: 2, minor: 43, patch: 0, raw: "git version 2.43.0" });
      expect(parseGitVersion("git version 2.39.5 (Apple Git-154)")).toEqual({
        major: 2,
        minor: 39,
        patch: 5,
        raw: "git version 2.39.5 (Apple Git-154)",
      });
      expect(parseGitVersion("git version 2.38.0-rc0")).toMatchObject({ major: 2, minor: 38, patch: 0 });
      expect(parseGitVersion("git version 3.0")).toMatchObject({ major: 3, minor: 0, patch: 0 });
      expect(parseGitVersion("not git at all")).toBeUndefined();

      expect(isGitVersionSupported({ major: 2, minor: 38 })).toBe(true);
      expect(isGitVersionSupported({ major: 2, minor: 43 })).toBe(true);
      expect(isGitVersionSupported({ major: 3, minor: 0 })).toBe(true);
      expect(isGitVersionSupported({ major: 2, minor: 37 })).toBe(false);
      expect(isGitVersionSupported({ major: 1, minor: 99 })).toBe(false);
    });

    it("checkGitVersion succeeds on git >= 2.38 and fails fast with a clear diagnostic naming detected & 2.38 when older or unparseable", async () => {
      const withGitOutput = (stdout: string) =>
        Layer.succeed(
          TrainGit.Service,
          TrainGit.Service.of({
            run: (args) => {
              expect(args).toEqual(["--version"]);
              return Effect.succeed({ code: 0, stdout, stderr: "" });
            },
          }),
        );

      const ok = await Effect.runPromise(TrainGit.checkGitVersion().pipe(Effect.provide(withGitOutput("git version 2.43.0\n"))));
      expect(ok).toMatchObject({ major: 2, minor: 43, patch: 0 });

      const oldExit = await Effect.runPromiseExit(
        TrainGit.checkGitVersion().pipe(Effect.provide(withGitOutput("git version 2.34.1\n"))),
      );
      expect(Exit.isFailure(oldExit)).toBe(true);
      if (Exit.isFailure(oldExit)) {
        const err = Result.getOrUndefined(Cause.findError(oldExit.cause));
        expect(err).toBeInstanceOf(GitVersionError);
        expect(err?.message).toContain("2.34.1");
        expect(err?.message).toContain("2.38");
        expect(daemonExitLine(oldExit)).toMatchObject({
          level: "error",
          msg: "train.startup-failed",
          cause: expect.stringMatching(/2\.34\.1.*2\.38/),
        });
      }

      const badExit = await Effect.runPromiseExit(
        TrainGit.checkGitVersion().pipe(Effect.provide(withGitOutput("weird output\n"))),
      );
      expect(Exit.isFailure(badExit)).toBe(true);
      if (Exit.isFailure(badExit)) {
        const err = Result.getOrUndefined(Cause.findError(badExit.cause));
        expect(err).toBeInstanceOf(GitVersionError);
        expect(err?.message).toContain("2.38");
      }
    });
  });

  describe("train host missing-gate hygiene backstop", () => {
    it("invokes hygiene asynchronously with bounded concurrency, respects GraphQL headroom & cooldowns, and stops on 429", async () => {
      const sent: { headers: Record<string, string>; body: ReturnType<typeof trainPrGateEvent> }[] = [];
      let active = 0;
      let peak = 0;
      let throttleAt = Infinity;
      const aws = TrainAws.make({
        region: "us-east-1",
        request: (_svc, _url, _method, headers, body) =>
          Effect.gen(function* () {
            active++;
            peak = Math.max(peak, active);
            try {
              yield* Effect.sleep(Duration.millis(5));
              const parsed = JSON.parse(body) as ReturnType<typeof trainPrGateEvent>;
              if (sent.length >= throttleAt) return { status: 429, text: "TooManyRequestsException" };
              sent.push({ headers, body: parsed });
              return { status: 202, text: "" };
            } finally {
              active--;
            }
          }),
      });

      const trigger = makeMissingGateBackstop({
        aws,
        hygieneFunctionName: "shrincs-review-hygiene",
        contentRepo: "example/review",
        minGraphqlRemaining: 3000,
        limit: 10,
      });

      const nowMs = Date.parse("2026-12-20T12:20:00Z");
      const oldAt = "2026-12-20T12:00:00Z";
      const makeVerdict = (n: number) =>
        [
          n,
          {
            ok: false as const,
            number: n,
            skip: "gate-missing" as const,
            missingGate: {
              number: n,
              headOid: String(n).padStart(40, "a"),
              headRef: `t/TASK-1/${n}`,
              baseRef: "main",
              updatedAt: oldAt,
            },
          },
        ] as const;

      const verdicts = Array.from({ length: 6 }, (_, i) => makeVerdict(i + 1));

      // Below GraphQL headroom floor: triggers nothing.
      const skippedLowBudget = await Effect.runPromise(
        trigger(verdicts, nowMs, 2500).pipe(Effect.provide(Logger.layer([Logger.make(() => {})]))),
      );
      expect(skippedLowBudget).toBe(0);
      expect(sent).toHaveLength(0);

      // Healthy GraphQL budget: triggers all 6 with async InvocationType=Event and bounded concurrency.
      const triggered = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(trigger(verdicts, nowMs, 4000));
          for (let i = 0; i < 10; i++) yield* TestClock.adjust(Duration.millis(5));
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([Logger.make(() => {})])))),
      );
      expect(triggered).toBe(6);
      expect(peak).toBeLessThanOrEqual(MISSING_GATE_BACKSTOP_CONCURRENCY);
      expect(sent[0]!.headers["x-amz-invocation-type"]).toBe("Event");
      expect(sent[0]!.body).toMatchObject({
        kind: "pull_request.synchronize",
        repo: "example/review",
        pr: { number: 1, head_sha: String(1).padStart(40, "a"), state: "open" },
      });

      // Immediately repeating the same heads stays inside cooldown (0 triggers).
      const repeated = await Effect.runPromise(
        trigger(verdicts, nowMs + 60_000, 4000).pipe(Effect.provide(Logger.layer([Logger.make(() => {})]))),
      );
      expect(repeated).toBe(0);

      // On HTTP 429 throttling, stops dispatching new items cleanly without failing.
      sent.length = 0;
      throttleAt = 1;
      const moreVerdicts = [makeVerdict(10), makeVerdict(11), makeVerdict(12), makeVerdict(13)];
      const throttledTrigger = makeMissingGateBackstop({
        aws,
        hygieneFunctionName: "shrincs-review-hygiene",
        contentRepo: "example/review",
        concurrency: 1,
      });
      const triggeredBeforeThrottle = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(throttledTrigger(moreVerdicts, nowMs, 4000));
          for (let i = 0; i < 10; i++) yield* TestClock.adjust(Duration.millis(5));
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), Logger.layer([Logger.make(() => {})])))),
      );
      expect(triggeredBeforeThrottle).toBe(1);
    });

    it("makeDaemonPass still runs triggerMissingGates using refreshed verdicts when train.cycle() fails (#264966)", async () => {
      const triggeredSizes: number[] = [];
      const oldAt = "2026-12-31T23:08:35Z";
      const missingVerdict = [
        264767,
        {
          ok: false as const,
          number: 264767,
          skip: "gate-missing" as const,
          missingGate: {
            number: 264767,
            headOid: "2".repeat(40),
            headRef: "t/TASK-165689/430165",
            baseRef: "main",
            updatedAt: oldAt,
          },
        },
      ] as const;

      const aws = TrainAws.testLayer({
        sqsReceive: () => Effect.succeed({ Messages: [] }),
        sqsDelete: () => Effect.void,
      });
      const trainStub = {
        config: { maxBatch: 100 },
        lastScanAt: () => Effect.succeed(0),
        noteHinted: () => Effect.void,
        cycle: () => Effect.fail(new Error("fetchMirror timed out")),
        verdicts: () => Effect.succeed([missingVerdict]),
      } as unknown as Train.Interface;
      const stateStub = {
        lock: () => Effect.succeed(true),
        unlock: () => Effect.void,
        status: () => Effect.void,
      } as unknown as TrainDynamoState.Interface;
      const ghStub = {
        stats: () => Effect.succeed({ calls: 1, graphqlCalls: 1, graphqlPoints: 1, retries: 0, rateLimitWaitsMs: 0, lastRate: { remaining: 9000, cost: 1, resetAt: oldAt } }),
      } as unknown as TrainGitHub.Interface;

      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-31T23:25:00Z"));
          const lockHeld = yield* Ref.make(false);
          const book = new StatusBook();
          const statusCtx = yield* makeStatusContext({
            book,
            mode: "live",
            publishDocs: () => Effect.void,
            lockHeld,
          });
          const pass = makeDaemonPass({
            mode: "live",
            eventsQueueUrl: "q",
            gh: ghStub,
            state: stateStub,
            train: trainStub,
            book,
            statusCtx,
            lockHeld,
            me: "host-1",
            triggerMissingGates: (verdicts, _nowMs, remaining) =>
              Effect.sync(() => {
                expect(remaining).toBe(9000);
                triggeredSizes.push(verdicts.length);
                return verdicts.length;
              }),
          });
          const fiber = yield* Effect.forkChild(pass);
          yield* TestClock.adjust(Duration.seconds(65));
          yield* Fiber.join(fiber);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              aws,
              Layer.succeed(Train.Service, trainStub),
              TestClock.layer(),
              Logger.layer([Logger.make(() => {})]),
            ),
          ),
        ),
      );
      expect(triggeredSizes).toEqual([1]);
    });

    it("skips missing-gate backstop invokes against read-only *-train-verdict functions unless MISSING_GATE_FUNCTION_NAME is set", async () => {
      expect(DEFAULT_CHECKER_TIMEOUT_MS).toBe(30 * 60_000);
      expect(DEFAULT_CHECKER_TIMEOUT_MS).toBeGreaterThan(DEFAULT_STEP_TIMEOUT_MS);

      expect(
        resolveMissingGateFunctionName({
          hygieneFunctionName: "shrincs-review-train-verdict",
          missingGateFunctionName: Option.none(),
        }),
      ).toBeUndefined();
      expect(
        resolveMissingGateFunctionName({
          hygieneFunctionName: "shrincs-review-train-verdict",
          missingGateFunctionName: Option.some("shrincs-review-hygiene"),
        }),
      ).toBe("shrincs-review-hygiene");
      expect(
        resolveMissingGateFunctionName({
          hygieneFunctionName: "shrincs-review-hygiene",
          missingGateFunctionName: Option.none(),
        }),
      ).toBe("shrincs-review-hygiene");

      let called = 0;
      const aws = TrainAws.make({
        region: "us-east-1",
        request: () =>
          Effect.sync(() => {
            called++;
            return { status: 202, text: "" };
          }),
      });
      const trigger = makeMissingGateBackstop({
        aws,
        hygieneFunctionName: "shrincs-review-train-verdict",
        contentRepo: "example/review",
      });
      const nowMs = Date.parse("2026-12-20T12:20:00Z");
      const verdict = [
        42,
        {
          ok: false as const,
          number: 42,
          skip: "gate-missing" as const,
          missingGate: {
            number: 42,
            headOid: "a".repeat(40),
            headRef: "t/TASK-1/42",
            baseRef: "main",
            updatedAt: "2026-12-20T12:00:00Z",
          },
        },
      ] as const;
      const triggered = await Effect.runPromise(
        trigger([verdict], nowMs, 5000).pipe(Effect.provide(Logger.layer([Logger.make(() => {})]))),
      );
      expect(triggered).toBe(0);
      expect(called).toBe(0);
    });

    it("hydrates StatusBook and StatusContext from DynamoDB on startup so restarts preserve status.json and batches", async () => {
      const priorCycle = {
        at: "2027-01-01T14:10:09.608Z",
        candidates: 1000,
        batch: {
          base: "a".repeat(40),
          tip: "b".repeat(40),
          prs: [266743, 266744],
          dropped: [],
          checks: [{ name: "validate", ok: true, ms: 224944 }],
          rebuilds: 1,
          verdict: "passed" as const,
        },
        pushed: { tip: "b".repeat(40), prs: [266743, 266744], dryRun: false },
        ms: { fetch: 172280, build: 213697, checks: 1091217, verify: 215971, verdict: 180004, push: 347683, total: 2318106 },
        graphqlPoints: 415,
      };
      const statusSavedAt = "2027-01-01T14:48:47.721Z";
      const ddbLayer = TrainDynamoState.layer("shrincs-review-merge-train").pipe(
        Layer.provide(
          TrainAws.testLayer({
            ddb: <T>(op: string) =>
              Effect.sync(() => {
                if (op === "GetItem") {
                  return {
                    Item: {
                      status: {
                        S: JSON.stringify({
                          mode: "live",
                          eligible: 4930,
                          skips: { "gate-failed": 138, held: 12 },
                          graphql_remaining: 9832,
                          at: statusSavedAt,
                        }),
                      },
                    },
                  } as T;
                }
                if (op === "Query") {
                  return { Items: [{ report: { S: JSON.stringify(priorCycle) } }] } as T;
                }
                throw new Error(`unexpected ddb op ${op}`);
              }),
          }),
        ),
      );

      const published: Record<string, unknown>[] = [];
      await Effect.runPromise(
        Effect.gen(function* () {
          const state = yield* TrainDynamoState.Service;
          const book = new StatusBook();
          const ctx = yield* makeStatusContext({
            book,
            mode: "live",
            publishDocs: (docs) => Effect.sync(() => void published.push(docs)),
          });
          const ok = yield* hydrateStatusFromState(state, book, ctx, "live");
          expect(ok).toBe(true);
          expect(book.batches).toHaveLength(1);
          expect(book.last?.pushed?.tip).toBe("b".repeat(40));

          // First heartbeat of a post-restart cold-start cycle preserves prior eligible, skipped, updated_at, and last_cycle!
          const restartMs = Date.parse("2027-01-01T15:20:32.538Z");
          yield* Ref.update(ctx.freshness, (f) => beginStatusCycle(f, restartMs));
          yield* publishStatusHeartbeat(ctx, restartMs);
        }).pipe(
          Effect.provide(ddbLayer),
          Effect.provide(Logger.layer([Logger.make(() => {})])),
        ),
      );

      expect(published).toHaveLength(1);
      const statusDoc = published[0]!["status.json"] as Record<string, unknown>;
      expect(statusDoc).toMatchObject({
        mode: "live",
        updated_at: statusSavedAt,
        last_success_at: statusSavedAt,
        eligible: 4930,
        skipped: { "gate-failed": 138, held: 12 },
        graphql_remaining: 9832,
        cycle_in_progress: true,
        stalled: false,
        last_cycle: expect.objectContaining({
          at: priorCycle.at,
          batch: 2,
          pushed: { prs: 2, tip: "b".repeat(40), dry_run: false },
        }),
      });
    });
  });
});
