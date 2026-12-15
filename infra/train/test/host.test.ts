import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { afterAll, describe, expect, it } from "vitest";
import { AwsConditionalCheckFailed, AwsRequestError, timeoutFor, TrainAws } from "../src/aws.ts";
import { checkRequest } from "../src/checker-main.ts";
import { askChecker, DynamoState, dynamoStateLayer, hygieneVerdictLayer, prsFromEvents, readHostConfig } from "../src/host.ts";
import { VerdictProvider } from "../src/train.ts";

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

    const badMode = await Effect.runPromiseExit(readHostConfig({ ...env, TRAIN_MODE: "yolo" }));
    expect(Exit.isFailure(badMode)).toBe(true);

    const missingFn = await Effect.runPromiseExit(readHostConfig({ ...env, HYGIENE_FUNCTION_NAME: "" }));
    expect(Exit.isFailure(missingFn)).toBe(true);
    if (Exit.isFailure(missingFn)) {
      expect(String(missingFn.cause)).toMatch(/HYGIENE_FUNCTION_NAME/);
    }

    const badInt = await Effect.runPromiseExit(readHostConfig({ ...env, MAX_BATCH: "0" }));
    expect(Exit.isFailure(badInt)).toBe(true);

    const upperBool = await Effect.runPromise(readHostConfig({ ...env, IGNORE_HOLD_IN_DRY_RUN: "TRUE", HTTPS_PROXY: "" }));
    expect(upperBool.ignoreHoldInDryRun).toBe(true);
  });

  it("gives Lambda invokes and SQS long polls their own timeouts", () => {
    expect(timeoutFor("https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/h/invocations")).toBe(330_000);
    expect(timeoutFor("https://sqs.us-east-1.amazonaws.com/")).toBe(40_000);
    expect(timeoutFor("https://dynamodb.us-east-1.amazonaws.com/")).toBe(30_000);
  });

  it("takes PR numbers from train events, ignoring junk and tolerating null fields", () => {
    expect(prsFromEvents([JSON.stringify({ pr: { number: 5 }, check: null }), JSON.stringify({ check: { pull_requests: [7, "x", -1] } }), "not json", JSON.stringify({ push: {} })]).sort()).toEqual([5, 7]);
    // Reviews, and checks on fork PRs (no PR numbers) by head SHA.
    const byHead = (sha: string) => (sha === "a".repeat(40) ? 11 : undefined);
    expect(prsFromEvents([JSON.stringify({ review: { pr: 9 } }), JSON.stringify({ check: { pull_requests: [], head_sha: "a".repeat(40) } }), JSON.stringify({ check: { head_sha: "b".repeat(40) } })], byHead).sort((a, b) => a - b)).toEqual([9, 11]);
  });

  it("the lock is a conditional put: free, expired, or already ours", async () => {
    const calls: unknown[] = [];
    let fail = false;
    const awsLayer = Layer.succeed(
      TrainAws.Service,
      TrainAws.Service.of({
        region: "us-east-1",
        request: () => Effect.die("unused"),
        json: () => Effect.die("unused"),
        invoke: () => Effect.die("unused"),
        sqsReceive: () => Effect.die("unused"),
        sqsDelete: () => Effect.die("unused"),
        ddb: (op, p) =>
          Effect.gen(function* () {
            calls.push([op, p]);
            if (fail) {
              return yield* new AwsConditionalCheckFailed({ target: "DynamoDB_20120810.PutItem", body: "held" });
            }
            return {} as never;
          }),
      }),
    );

    const layer = dynamoStateLayer("tbl").pipe(
      Layer.provide(awsLayer),
      Layer.merge(TestClock.layer()),
    );

    const { first, second } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const st = yield* DynamoState;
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

  it("asks hygiene 10 PRs at a time and treats a failed chunk as unavailable (absent)", async () => {
    const sent: number[][] = [];
    const awsLayer = Layer.succeed(
      TrainAws.Service,
      TrainAws.Service.of({
        region: "us-east-1",
        request: () => Effect.die("unused"),
        json: () => Effect.die("unused"),
        sqsReceive: () => Effect.die("unused"),
        sqsDelete: () => Effect.die("unused"),
        ddb: () => Effect.die("unused"),
        invoke: (_fn, payload) =>
          Effect.gen(function* () {
            const req = payload as { train: { prs: { number: number }[] } };
            const nums = req.train.prs.map((p) => p.number);
            sent.push(nums);
            if (nums.includes(21)) {
              return yield* new AwsRequestError({ service: "lambda", target: "invoke:h", status: 429, body: "throttled" });
            }
            return { verdicts: nums.map((n) => ({ number: n, conclusion: "success", reasons: ["ok"] })) } as never;
          }),
      }),
    );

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

  it("checker accepts only WORK_DIR/batch-<sha12> trees and its own context file", () => {
    const work = join(dir, "work");
    mkdirSync(join(work, "batch-0123456789ab"), { recursive: true });
    const ok = checkRequest(JSON.stringify({ tree: join(work, "batch-0123456789ab"), context: join(work, "implementer-context.json") }), work);
    expect(Result.isSuccess(ok)).toBe(true);
    if (Result.isSuccess(ok)) {
      expect(ok.success).toMatchObject({ context: join(work, "implementer-context.json") });
    }
    for (const bad of [{ tree: "/etc" }, { tree: join(work, "../work/batch-0123456789ab/..") }, { tree: join(work, "batch-x") }, { tree: join(work, "batch-0123456789ab"), context: "/etc/shadow" }]) {
      const res = checkRequest(JSON.stringify(bad), work);
      expect(Result.isFailure(res), JSON.stringify(bad)).toBe(true);
    }
  });

  it("talks to the checker over a Unix socket, one JSON line each way, and fails fast on EOF or error JSON", async () => {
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
  });
});
