import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { TrainAws, type TrainFetch } from "../src/aws.ts";

describe("TrainAws.layer (ADR 5098)", () => {
  const staticEnv = {
    AWS_ACCESS_KEY_ID: "AKIA_TEST",
    AWS_SECRET_ACCESS_KEY: "secret_test",
    AWS_SESSION_TOKEN: "token_test",
  };

  it("maps DynamoDB ConditionalCheckFailedException to AwsConditionalCheckFailed", async () => {
    const fakeFetch: TrainFetch = async () => ({
      status: 400,
      text: async () => JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
    });
    const layer = TrainAws.layer({ region: "us-east-1", env: staticEnv, fetch: fakeFetch });
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const aws = yield* TrainAws.Service;
        return yield* aws.ddb("PutItem", {});
      }).pipe(Effect.provide(layer)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = Cause.findError(exit.cause);
      expect(Result.isSuccess(err) && err.success._tag).toBe("TrainAws.ConditionalCheckFailed");
    }
  });

  it("maps Lambda function errorType to AwsFunctionError and validates function name", async () => {
    const fakeFetch: TrainFetch = async () => ({
      status: 200,
      text: async () => JSON.stringify({ errorType: "Runtime.ExitError", errorMessage: "boom" }),
    });
    const layer = TrainAws.layer({ region: "us-east-1", env: staticEnv, fetch: fakeFetch });

    const fnExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const aws = yield* TrainAws.Service;
        return yield* aws.invoke("my-fn", {});
      }).pipe(Effect.provide(layer)),
    );
    expect(Exit.isFailure(fnExit)).toBe(true);
    if (Exit.isFailure(fnExit)) {
      const err = Cause.findError(fnExit.cause);
      expect(Result.isSuccess(err) && err.success._tag).toBe("TrainAws.FunctionError");
    }

    const badNameExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const aws = yield* TrainAws.Service;
        return yield* aws.invoke("../evil", {});
      }).pipe(Effect.provide(layer)),
    );
    expect(Exit.isFailure(badNameExit)).toBe(true);
    if (Exit.isFailure(badNameExit)) {
      const err = Cause.findError(badNameExit.cause);
      expect(Result.isSuccess(err) && err.success._tag).toBe("TrainAws.InvalidInputError");
    }
  });

  it("caches IMDS credentials until 5 minutes before expiry", async () => {
    let imdsCalls = 0;
    const baseMs = Date.parse("2026-12-14T12:00:00Z");
    const fakeFetch: TrainFetch = async (url) => {
      if (url.includes("169.254.169.254/latest/api/token")) return { status: 200, text: async () => "imds-tok" };
      if (url.includes("security-credentials/")) {
        if (url.endsWith("security-credentials/")) return { status: 200, text: async () => "train-role" };
        imdsCalls++;
        return {
          status: 200,
          text: async () => JSON.stringify({
            AccessKeyId: `AKIA_${imdsCalls}`,
            SecretAccessKey: "sec",
            Token: "tok",
            Expiration: new Date(baseMs + imdsCalls * 3600_000).toISOString(),
          }),
        };
      }
      return { status: 200, text: async () => "{}" };
    };
    const layer = TrainAws.layer({ region: "us-east-1", env: {}, fetch: fakeFetch }).pipe(
      Layer.merge(TestClock.layer()),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(baseMs);
        const aws = yield* TrainAws.Service;
        yield* aws.ddb("GetItem", {});
        yield* aws.ddb("GetItem", {});
        expect(imdsCalls).toBe(1);
        yield* TestClock.adjust(Duration.minutes(56));
        yield* aws.ddb("GetItem", {});
        expect(imdsCalls).toBe(2);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("asks SQS for each message's SentTimestamp and keeps it", async () => {
    const sent: unknown[] = [];
    const fakeFetch: TrainFetch = async (_url, init) => {
      sent.push(JSON.parse(String(init.body)));
      return {
        status: 200,
        text: async () => JSON.stringify({ Messages: [{ MessageId: "m", ReceiptHandle: "rh", Body: "{}", Attributes: { SentTimestamp: "1765800000000" } }] }),
      };
    };
    const layer = TrainAws.layer({ region: "us-east-1", env: staticEnv, fetch: fakeFetch });
    const r = await Effect.runPromise(
      Effect.gen(function* () {
        const aws = yield* TrainAws.Service;
        return yield* aws.sqsReceive("q", 0);
      }).pipe(Effect.provide(layer)),
    );
    expect(sent).toEqual([{ QueueUrl: "q", WaitTimeSeconds: 0, MaxNumberOfMessages: 10, MessageSystemAttributeNames: ["SentTimestamp"] }]);
    expect(r.Messages?.[0]?.Attributes?.SentTimestamp).toBe("1765800000000");
  });

  it("deletes SQS messages in batches of 10 and logs, but does not fail on, Failed entries", async () => {
    const batches: number[] = [];
    const fakeFetch: TrainFetch = async (_url, init) => {
      const entries = (JSON.parse(String(init.body)) as { Entries: unknown[] }).Entries;
      batches.push(entries.length);
      const failed = batches.length === 2 ? [{ Id: "0", Code: "ReceiptHandleIsInvalid", SenderFault: true }] : [];
      return { status: 200, text: async () => JSON.stringify({ Successful: [], Failed: failed }) };
    };
    const logs: string[] = [];
    const capture = Logger.make(({ message }) => void logs.push(Array.isArray(message) ? message.join(" ") : String(message)));
    const layer = TrainAws.layer({ region: "us-east-1", env: staticEnv, fetch: fakeFetch });
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const aws = yield* TrainAws.Service;
        yield* aws.sqsDelete("q", Array.from({ length: 23 }, (_, i) => `rh-${i}`));
      }).pipe(Effect.provide(Layer.mergeAll(layer, Logger.layer([capture])))),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(batches).toEqual([10, 10, 3]);
    expect(logs).toEqual(["train.events-delete-failed"]);
  });
});
