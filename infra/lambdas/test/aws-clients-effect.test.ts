// Effect-level tests for lib/aws/{cloudfront,dynamodb,sqs,ec2}.ts:
// pure AWS error classification, Schema.TaggedError classes, Effect.fn operations,
// and Promise adapter error identity preservation (===).
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "vitest";
import {
  classifyCloudFrontError,
  CloudFrontCdn,
  CloudFrontOperationError,
  makeCloudFrontCdnEffect,
} from "../lib/aws/cloudfront.ts";
import {
  classifyDynamoDbError,
  DynamoDbOperationError,
  DynamoTable,
  makeDynamoTableEffect,
  marshalItem,
} from "../lib/aws/dynamodb.ts";
import {
  classifyEc2Error,
  Ec2Compute,
  Ec2OperationError,
  makeEc2ComputeEffect,
} from "../lib/aws/ec2.ts";
import { describeCommand, type SdkClient } from "../lib/aws/sdk.ts";
import {
  classifySqsError,
  makeSqsQueueEffect,
  SqsOperationError,
  SqsQueue,
} from "../lib/aws/sqs.ts";

function sdk(h: (name: string, input: Record<string, any>) => unknown): SdkClient & { seen: { name: string; input: Record<string, any> }[] } {
  const seen: { name: string; input: Record<string, any> }[] = [];
  return {
    seen,
    async send(cmd: unknown) {
      const d = describeCommand(cmd);
      seen.push(d);
      return h(d.name, d.input);
    },
  };
}

const svcErr = (name: string, status?: number, extra?: Record<string, unknown>) =>
  Object.assign(new Error(name), {
    name,
    ...(status !== undefined ? { $metadata: { httpStatusCode: status } } : {}),
    ...extra,
  });

function extractFailure<A, E>(exit: Exit.Exit<A, E>): E {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isSuccess(exit)) throw new Error("expected failure exit");
  return Cause.squash(exit.cause) as E;
}

describe("classifyDynamoDbError", () => {
  it("classifies DynamoDB SDK errors by name and HTTP status", () => {
    expect(classifyDynamoDbError(svcErr("ConditionalCheckFailedException", 400))).toBe("conditional_check_failed");
    expect(classifyDynamoDbError(svcErr("TransactionCanceledException", 400))).toBe("transaction_canceled");
    expect(classifyDynamoDbError(svcErr("ResourceNotFoundException", 400))).toBe("resource_not_found");
    expect(classifyDynamoDbError(svcErr("ProvisionedThroughputExceededException", 400))).toBe("throttled");
    expect(classifyDynamoDbError(svcErr("ThrottlingException", 400))).toBe("throttled");
    expect(classifyDynamoDbError(svcErr("RequestLimitExceeded", 400))).toBe("throttled");
    expect(classifyDynamoDbError(svcErr("Other", 429))).toBe("throttled");
    expect(classifyDynamoDbError(svcErr("ValidationException", 400))).toBe("validation");
    expect(classifyDynamoDbError(svcErr("InternalServerError", 500))).toBe("unknown");
    expect(classifyDynamoDbError(null)).toBe("unknown");
    expect(classifyDynamoDbError("plain-string")).toBe("unknown");
  });
});

describe("DynamoTable Effect-first API", () => {
  it("maps ConditionalCheckFailedException on put/update while preserving TransactionCanceledException and exact error identity", async () => {
    const condErr = svcErr("ConditionalCheckFailedException", 400);
    const txCanceledErr = svcErr("TransactionCanceledException", 400);
    const throttledErr = svcErr("ProvisionedThroughputExceededException", 400);

    const c = sdk((name, input) => {
      if (name === "PutItemCommand") {
        if (input.Item.pk.S === "cond") throw condErr;
        if (input.Item.pk.S === "tx") throw txCanceledErr;
        return {};
      }
      if (name === "UpdateItemCommand") {
        if (input.Key.pk.S === "cond") throw condErr;
        if (input.Key.pk.S === "tx") throw txCanceledErr;
        return { Attributes: marshalItem({ pk: input.Key.pk.S, state: "DONE" }) };
      }
      if (name === "GetItemCommand") {
        if (input.Key.pk.S === "throttled") throw throttledErr;
        if (input.Key.pk.S === "missing") return {};
        return { Item: marshalItem({ pk: "ok", n: 7 }) };
      }
      if (name === "ScanCommand") {
        if (input.ExclusiveStartKey) throw throttledErr;
        return { Items: [marshalItem({ pk: "1" })], LastEvaluatedKey: marshalItem({ pk: "1" }) };
      }
      return {};
    });

    const table = new DynamoTable(c);

    // ConditionalCheckFailedException maps to false / undefined.
    expect(await Effect.runPromise(table.putEffect("jobs", { pk: "ok" }, { notExists: ["pk"] }))).toBe(true);
    expect(await Effect.runPromise(table.putEffect("jobs", { pk: "cond" }, { notExists: ["pk"] }))).toBe(false);
    expect(await Effect.runPromise(table.updateEffect("jobs", { pk: "cond" }, { set: { state: "DONE" } }))).toBeUndefined();
    expect(await Effect.runPromise(table.updateEffect("jobs", { pk: "ok" }, { set: { state: "DONE" } }))).toEqual({ pk: "ok", state: "DONE" });
    expect(await Effect.runPromise(table.getEffect("jobs", { pk: "ok" }))).toEqual({ pk: "ok", n: 7 });
    expect(await Effect.runPromise(table.getEffect("jobs", { pk: "missing" }))).toBeUndefined();

    // TransactionCanceledException is NOT swallowed; typed error preserves exact cause (===).
    const putTxExit = await Effect.runPromiseExit(table.putEffect("jobs", { pk: "tx" }));
    const putTxErr = extractFailure(putTxExit);
    expect(putTxErr).toBeInstanceOf(DynamoDbOperationError);
    expect(putTxErr._tag).toBe("Lambda.DynamoDbOperationError");
    expect(putTxErr.operation).toBe("DynamoTable.put");
    expect(putTxErr.table).toBe("jobs");
    expect(putTxErr.kind).toBe("transaction_canceled");
    expect(putTxErr.status).toBe(400);
    expect(putTxErr.cause).toBe(txCanceledErr);

    const updateTxExit = await Effect.runPromiseExit(table.updateEffect("jobs", { pk: "tx" }, { set: { state: "DONE" } }));
    const updateTxErr = extractFailure(updateTxExit);
    expect(updateTxErr).toBeInstanceOf(DynamoDbOperationError);
    expect(updateTxErr.kind).toBe("transaction_canceled");
    expect(updateTxErr.cause).toBe(txCanceledErr);

    // Promise adapters unwrap error.cause preserving exact identity (===).
    await expect(table.put("jobs", { pk: "tx" })).rejects.toBe(txCanceledErr);
    await expect(table.update("jobs", { pk: "tx" }, { set: { state: "DONE" } })).rejects.toBe(txCanceledErr);
    await expect(table.get("jobs", { pk: "throttled" })).rejects.toBe(throttledErr);
    await expect(table.scan("jobs")).rejects.toBe(throttledErr);

    // Effect.catchTag recovers typed DynamoDbOperationError cleanly.
    const recovered = await Effect.runPromise(
      table.getEffect("jobs", { pk: "throttled" }).pipe(
        Effect.catchTag("Lambda.DynamoDbOperationError", (err) => Effect.succeed({ pk: err.kind })),
      ),
    );
    expect(recovered).toEqual({ pk: "throttled" });
  });

  it("classifies empty_update, marshal_failed, and unmarshal_failed with exact Promise Error messages", async () => {
    const c = sdk((name) => {
      if (name === "GetItemCommand") return { Item: { pk: { unsupported: true } } };
      return {};
    });
    const ops = makeDynamoTableEffect(c);
    const table = new DynamoTable(c);

    const emptyExit = await Effect.runPromiseExit(ops.updateEffect("jobs", { pk: "1" }, {}));
    const emptyErr = extractFailure(emptyExit);
    expect(emptyErr).toBeInstanceOf(DynamoDbOperationError);
    expect(emptyErr.kind).toBe("empty_update");
    expect((emptyErr.cause as Error).message).toBe("dynamodb: empty update");
    await expect(table.update("jobs", { pk: "1" }, {})).rejects.toThrow("dynamodb: empty update");

    const marshalExit = await Effect.runPromiseExit(ops.putEffect("jobs", { pk: "1", bad: Number.NaN }));
    const marshalErr = extractFailure(marshalExit);
    expect(marshalErr).toBeInstanceOf(DynamoDbOperationError);
    expect(marshalErr.kind).toBe("marshal_failed");
    expect((marshalErr.cause as Error).message).toBe("dynamodb: non-finite number");
    await expect(table.put("jobs", { pk: "1", bad: Number.NaN })).rejects.toThrow("dynamodb: non-finite number");

    const unmarshalExit = await Effect.runPromiseExit(ops.getEffect("jobs", { pk: "1" }));
    const unmarshalErr = extractFailure(unmarshalExit);
    expect(unmarshalErr).toBeInstanceOf(DynamoDbOperationError);
    expect(unmarshalErr.kind).toBe("unmarshal_failed");
    expect((unmarshalErr.cause as Error).message).toBe("dynamodb: unsupported attribute type");
    await expect(table.get("jobs", { pk: "1" })).rejects.toThrow("dynamodb: unsupported attribute type");
  });
});

describe("classifySqsError", () => {
  it("classifies SQS SDK errors by name and HTTP status", () => {
    expect(classifySqsError(svcErr("QueueDoesNotExist", 400))).toBe("queue_not_found");
    expect(classifySqsError(svcErr("AWS.SimpleQueueService.NonExistentQueue", 400))).toBe("queue_not_found");
    expect(classifySqsError(svcErr("ReceiptHandleIsInvalid", 400))).toBe("invalid_receipt_handle");
    expect(classifySqsError(svcErr("InvalidIdFormat", 400))).toBe("invalid_receipt_handle");
    expect(classifySqsError(svcErr("MessageNotInflight", 400))).toBe("message_not_inflight");
    expect(classifySqsError(svcErr("OverLimit", 403))).toBe("throttled");
    expect(classifySqsError(svcErr("RequestThrottled", 403))).toBe("throttled");
    expect(classifySqsError(svcErr("ThrottlingException", 400))).toBe("throttled");
    expect(classifySqsError(svcErr("Other", 429))).toBe("throttled");
    expect(classifySqsError(svcErr("BatchRequestTooLong", 400))).toBe("invalid_request");
    expect(classifySqsError(svcErr("InvalidMessageContents", 400))).toBe("invalid_request");
    expect(classifySqsError(svcErr("AccessDenied", 403))).toBe("access_denied");
    expect(classifySqsError(svcErr("Other", 403))).toBe("access_denied");
    expect(classifySqsError(svcErr("InternalFailure", 500))).toBe("unknown");
    expect(classifySqsError(null)).toBe("unknown");
    expect(classifySqsError("plain-string")).toBe("unknown");
  });
});

describe("SqsQueue Effect-first API", () => {
  it("supports Effect operations, typed SqsOperationError, catchTag, and exact Promise error identity", async () => {
    const missingQueueErr = svcErr("QueueDoesNotExist", 400);
    const badHandleErr = svcErr("ReceiptHandleIsInvalid", 400);
    const throttledErr = svcErr("RequestThrottled", 429);

    const c = sdk((name, input) => {
      if (name === "SendMessageCommand") {
        if (input.QueueUrl === "missing") throw missingQueueErr;
        return { MessageId: "msg-1" };
      }
      if (name === "SendMessageBatchCommand") {
        if (input.QueueUrl === "throttled") throw throttledErr;
        return { Failed: [{ Id: "1" }] };
      }
      if (name === "ReceiveMessageCommand") {
        if (input.QueueUrl === "missing") throw missingQueueErr;
        return { Messages: [{ MessageId: "m1", ReceiptHandle: "rh-1", Body: "secret-body" }] };
      }
      if (name === "DeleteMessageCommand") {
        if (input.ReceiptHandle === "bad") throw badHandleErr;
        return {};
      }
      if (name === "DeleteMessageBatchCommand") {
        if (input.QueueUrl === "throttled") throw throttledErr;
        return { Failed: [] };
      }
      return {};
    });

    const queue = new SqsQueue(c);
    const ops = makeSqsQueueEffect(c);

    expect(await Effect.runPromise(ops.sendEffect("q1", "payload"))).toBe("msg-1");
    expect(await Effect.runPromise(ops.sendBatchEffect("q1", ["a", "b"]))).toEqual({ failed: [1] });
    expect(await Effect.runPromise(ops.receiveEffect("q1", { max: 5 }))).toEqual([
      { id: "m1", receiptHandle: "rh-1", body: "secret-body", attributes: undefined },
    ]);
    await Effect.runPromise(ops.deleteEffect("q1", "rh-1"));
    expect(await Effect.runPromise(ops.deleteBatchEffect("q1", ["rh-1"]))).toEqual({ failed: [] });

    // Typed SqsOperationError on failure; does not expose message body or receipt handle fields.
    const sendExit = await Effect.runPromiseExit(queue.sendEffect("missing", "sensitive-payload"));
    const sendErr = extractFailure(sendExit);
    expect(sendErr).toBeInstanceOf(SqsOperationError);
    expect(sendErr._tag).toBe("Lambda.SqsOperationError");
    expect(sendErr.operation).toBe("SqsQueue.send");
    expect(sendErr.queueUrl).toBe("missing");
    expect(sendErr.kind).toBe("queue_not_found");
    expect(sendErr.status).toBe(400);
    expect(sendErr.cause).toBe(missingQueueErr);
    expect("body" in sendErr).toBe(false);

    const delExit = await Effect.runPromiseExit(queue.deleteEffect("q1", "bad"));
    const delErr = extractFailure(delExit);
    expect(delErr).toBeInstanceOf(SqsOperationError);
    expect(delErr.kind).toBe("invalid_receipt_handle");
    expect(delErr.cause).toBe(badHandleErr);
    expect("receiptHandle" in delErr).toBe(false);

    // Effect.catchTag recovery.
    const recovered = await Effect.runPromise(
      queue.sendBatchEffect("throttled", ["a"]).pipe(
        Effect.catchTag("Lambda.SqsOperationError", (err) => Effect.succeed({ failed: err.kind === "throttled" ? [0] : [] })),
      ),
    );
    expect(recovered).toEqual({ failed: [0] });

    // Promise adapters preserve exact error identity (===).
    await expect(queue.send("missing", "x")).rejects.toBe(missingQueueErr);
    await expect(queue.sendBatch("throttled", ["x"])).rejects.toBe(throttledErr);
    await expect(queue.receive("missing")).rejects.toBe(missingQueueErr);
    await expect(queue.delete("q1", "bad")).rejects.toBe(badHandleErr);
    await expect(queue.deleteBatch("throttled", ["rh"])).rejects.toBe(throttledErr);
  });
});

describe("classifyEc2Error", () => {
  it("classifies EC2 SDK errors by Code, name, and HTTP status", () => {
    expect(classifyEc2Error(svcErr("InsufficientInstanceCapacity", 500))).toBe("insufficient_capacity");
    expect(classifyEc2Error(svcErr("MaxSpotInstanceCountExceeded", 400))).toBe("insufficient_capacity");
    expect(classifyEc2Error(svcErr("InvalidInstanceID.NotFound", 400))).toBe("not_found");
    expect(classifyEc2Error(svcErr("InvalidLaunchTemplateId.NotFound", 400))).toBe("not_found");
    expect(classifyEc2Error(svcErr("Other", 404))).toBe("not_found");
    expect(classifyEc2Error(svcErr("RequestLimitExceeded", 503))).toBe("throttled");
    expect(classifyEc2Error(svcErr("Other", 429))).toBe("throttled");
    expect(classifyEc2Error(svcErr("UnauthorizedOperation", 403))).toBe("unauthorized");
    expect(classifyEc2Error(svcErr("Other", 403))).toBe("unauthorized");
    expect(classifyEc2Error(svcErr("InvalidParameterValue", 400))).toBe("invalid_parameter");
    // EC2 XML responses can carry the specific error code in `Code` with a generic `name`.
    expect(classifyEc2Error(svcErr("EC2ServiceException", 500, { Code: "InsufficientInstanceCapacity" }))).toBe("insufficient_capacity");
    expect(classifyEc2Error(svcErr("InternalError", 500))).toBe("unknown");
    expect(classifyEc2Error(null)).toBe("unknown");
    expect(classifyEc2Error("plain-string")).toBe("unknown");
  });
});

describe("Ec2Compute Effect-first API", () => {
  it("classifies local validation, missing_instance_id, and SDK errors while preserving exact Promise identity", async () => {
    const capErr = svcErr("InsufficientInstanceCapacity", 500);
    const unauthErr = svcErr("UnauthorizedOperation", 403);
    const notFoundErr = svcErr("InvalidInstanceID.NotFound", 400);

    const c = sdk((name, input) => {
      if (name === "RunInstancesCommand") {
        if (input.LaunchTemplate?.LaunchTemplateId === "lt-cap") throw capErr;
        if (input.LaunchTemplate?.LaunchTemplateId === "lt-empty") return { Instances: [] };
        return { Instances: [{ InstanceId: "i-42" }] };
      }
      if (name === "TerminateInstancesCommand") {
        if (input.InstanceIds?.includes("i-missing")) throw notFoundErr;
        return {};
      }
      if (name === "DescribeInstancesCommand") {
        if (input.InstanceIds?.includes("i-unauth")) throw unauthErr;
        return { Reservations: [{ Instances: [{ InstanceId: "i-42", State: { Name: "running" }, Tags: [] }] }] };
      }
      return {};
    });

    const ec2 = new Ec2Compute(c);
    const ops = makeEc2ComputeEffect(c);

    // Happy paths (including empty terminate no-op).
    expect(await Effect.runPromise(ops.runInstanceEffect({ launchTemplate: { id: "lt-1" }, tags: { role: "job" } }))).toBe("i-42");
    await Effect.runPromise(ops.terminateEffect([]));
    await Effect.runPromise(ops.terminateEffect(["i-42"]));
    expect(await Effect.runPromise(ops.describeEffect({ ids: ["i-42"] }))).toEqual([
      { id: "i-42", state: "running", launchTime: undefined, tags: {}, privateIp: undefined },
    ]);

    // Local validation failures -> kind: "invalid_input" with exact Promise error messages.
    const noLtExit = await Effect.runPromiseExit(ec2.runInstanceEffect({ launchTemplate: {}, tags: {} }));
    const noLtErr = extractFailure(noLtExit);
    expect(noLtErr).toBeInstanceOf(Ec2OperationError);
    expect(noLtErr._tag).toBe("Lambda.Ec2OperationError");
    expect(noLtErr.operation).toBe("Ec2Compute.runInstance");
    expect(noLtErr.kind).toBe("invalid_input");
    expect((noLtErr.cause as Error).message).toBe("ec2: launch template id or name required");
    await expect(ec2.runInstance({ launchTemplate: {}, tags: {} })).rejects.toThrow("ec2: launch template id or name required");

    const conflictExit = await Effect.runPromiseExit(
      ec2.runInstanceEffect({
        launchTemplate: { id: "lt-1" },
        subnetId: "subnet-1",
        networkInterface: { subnetId: "subnet-1", securityGroupIds: ["sg-1"] },
        tags: {},
      }),
    );
    expect(extractFailure(conflictExit).kind).toBe("invalid_input");

    const noSgExit = await Effect.runPromiseExit(
      ec2.runInstanceEffect({
        launchTemplate: { id: "lt-1" },
        networkInterface: { subnetId: "subnet-1", securityGroupIds: [] },
        tags: {},
      }),
    );
    expect(extractFailure(noSgExit).kind).toBe("invalid_input");

    // Empty RunInstances response -> kind: "missing_instance_id".
    const emptyExit = await Effect.runPromiseExit(ec2.runInstanceEffect({ launchTemplate: { id: "lt-empty" }, tags: {} }));
    const emptyErr = extractFailure(emptyExit);
    expect(emptyErr).toBeInstanceOf(Ec2OperationError);
    expect(emptyErr.kind).toBe("missing_instance_id");
    expect((emptyErr.cause as Error).message).toBe("ec2: RunInstances returned no instance");
    await expect(ec2.runInstance({ launchTemplate: { id: "lt-empty" }, tags: {} })).rejects.toThrow("ec2: RunInstances returned no instance");

    // SDK error classification and no userData leakage on the tagged error.
    const capExit = await Effect.runPromiseExit(
      ec2.runInstanceEffect({ launchTemplate: { id: "lt-cap" }, tags: {}, userData: "#!/bin/sh\necho SECRET_TOKEN" }),
    );
    const capTyped = extractFailure(capExit);
    expect(capTyped).toBeInstanceOf(Ec2OperationError);
    expect(capTyped.kind).toBe("insufficient_capacity");
    expect(capTyped.status).toBe(500);
    expect(capTyped.cause).toBe(capErr);
    expect("userData" in capTyped).toBe(false);

    // Effect.catchTag recovery.
    const recovered = await Effect.runPromise(
      ec2.describeEffect({ ids: ["i-unauth"] }).pipe(
        Effect.catchTag("Lambda.Ec2OperationError", (err) => Effect.succeed([{ id: err.kind, state: "denied", tags: {} }])),
      ),
    );
    expect(recovered).toEqual([{ id: "unauthorized", state: "denied", tags: {} }]);

    // Promise adapters preserve exact error identity (===).
    await expect(ec2.runInstance({ launchTemplate: { id: "lt-cap" }, tags: {} })).rejects.toBe(capErr);
    await expect(ec2.terminate(["i-missing"])).rejects.toBe(notFoundErr);
    await expect(ec2.describe({ ids: ["i-unauth"] })).rejects.toBe(unauthErr);
  });
});

describe("classifyCloudFrontError", () => {
  it("classifies CloudFront SDK errors by Code, name, and HTTP status", () => {
    expect(classifyCloudFrontError(svcErr("TooManyInvalidationsInProgress", 400))).toBe("too_many_invalidations_in_progress");
    expect(classifyCloudFrontError(svcErr("CloudFrontServiceException", 400, { Code: "TooManyInvalidationsInProgress" }))).toBe("too_many_invalidations_in_progress");
    expect(classifyCloudFrontError(svcErr("com.amazonaws.cloudfront#TooManyInvalidationsInProgress", 400))).toBe("too_many_invalidations_in_progress");
    expect(classifyCloudFrontError(svcErr("BatchTooLarge", 400))).toBe("batch_too_large");
    expect(classifyCloudFrontError(svcErr("AccessDenied", 403))).toBe("access_denied");
    expect(classifyCloudFrontError(svcErr("AccessDeniedException", 403))).toBe("access_denied");
    expect(classifyCloudFrontError(svcErr("Other", 403))).toBe("access_denied");
    expect(classifyCloudFrontError(svcErr("InvalidArgument", 400))).toBe("invalid_request");
    expect(classifyCloudFrontError(svcErr("InconsistentQuantities", 400))).toBe("invalid_request");
    expect(classifyCloudFrontError(svcErr("InternalError", 500))).toBe("unknown");
    expect(classifyCloudFrontError(null)).toBe("unknown");
    expect(classifyCloudFrontError("plain-string")).toBe("unknown");
  });
});

describe("CloudFrontCdn Effect-first API", () => {
  it("validates paths locally, sends CreateInvalidationCommand, classifies SDK errors, and preserves Promise error identity", async () => {
    const quotaErr = svcErr("TooManyInvalidationsInProgress", 400);
    const batchErr = svcErr("BatchTooLarge", 400);
    const deniedErr = svcErr("AccessDenied", 403);

    const c = sdk((name, input) => {
      if (name === "CreateInvalidationCommand") {
        if (input.DistributionId === "E-QUOTA") throw quotaErr;
        if (input.DistributionId === "E-BATCH") throw batchErr;
        if (input.DistributionId === "E-DENIED") throw deniedErr;
        return { Invalidation: { Id: "I-42" } };
      }
      return {};
    });

    const cdn = new CloudFrontCdn(c);
    const ops = makeCloudFrontCdnEffect(c);

    // Happy path with explicit CallerReference and default UUID CallerReference.
    expect(await Effect.runPromise(ops.invalidateEffect("E-OK", ["/index.html", "/about/*"], "ref-1"))).toBe("I-42");
    expect(c.seen[0]).toEqual({
      name: "CreateInvalidationCommand",
      input: {
        DistributionId: "E-OK",
        InvalidationBatch: {
          CallerReference: "ref-1",
          Paths: { Quantity: 2, Items: ["/index.html", "/about/*"] },
        },
      },
    });
    expect(await Effect.runPromise(ops.invalidateEffect("E-OK", ["/"]))).toBe("I-42");
    expect(typeof c.seen[1]!.input.InvalidationBatch.CallerReference).toBe("string");
    expect(c.seen[1]!.input.InvalidationBatch.CallerReference.length).toBeGreaterThan(0);

    // Local validation failures -> kind: "invalid_request" with exact Promise error messages.
    const emptyExit = await Effect.runPromiseExit(ops.invalidateEffect("E-OK", []));
    const emptyErr = extractFailure(emptyExit);
    expect(emptyErr).toBeInstanceOf(CloudFrontOperationError);
    expect(emptyErr._tag).toBe("Lambda.CloudFrontOperationError");
    expect(emptyErr.operation).toBe("CloudFrontCdn.invalidate");
    expect(emptyErr.distributionId).toBe("E-OK");
    expect(emptyErr.kind).toBe("invalid_request");
    expect((emptyErr.cause as Error).message).toBe("cloudfront: no paths");
    await expect(cdn.invalidate("E-OK", [])).rejects.toThrow("cloudfront: no paths");

    const badPathExit = await Effect.runPromiseExit(ops.invalidateEffect("E-OK", ["index.html"]));
    const badPathErr = extractFailure(badPathExit);
    expect(badPathErr).toBeInstanceOf(CloudFrontOperationError);
    expect(badPathErr.kind).toBe("invalid_request");
    expect((badPathErr.cause as Error).message).toBe('cloudfront: path must start with / ("index.html")');
    await expect(cdn.invalidate("E-OK", ["index.html"])).rejects.toThrow('cloudfront: path must start with / ("index.html")');

    // SDK error classification and exact cause preservation.
    const quotaExit = await Effect.runPromiseExit(cdn.invalidateEffect("E-QUOTA", ["/index.html"], "ref-q"));
    const quotaTyped = extractFailure(quotaExit);
    expect(quotaTyped).toBeInstanceOf(CloudFrontOperationError);
    expect(quotaTyped._tag).toBe("Lambda.CloudFrontOperationError");
    expect(quotaTyped.operation).toBe("CloudFrontCdn.invalidate");
    expect(quotaTyped.distributionId).toBe("E-QUOTA");
    expect(quotaTyped.kind).toBe("too_many_invalidations_in_progress");
    expect(quotaTyped.status).toBe(400);
    expect(quotaTyped.cause).toBe(quotaErr);

    const batchExit = await Effect.runPromiseExit(cdn.invalidateEffect("E-BATCH", ["/index.html"], "ref-b"));
    const batchTyped = extractFailure(batchExit);
    expect(batchTyped.kind).toBe("batch_too_large");
    expect(batchTyped.cause).toBe(batchErr);

    // Effect.catchTag recovery.
    const recovered = await Effect.runPromise(
      cdn.invalidateEffect("E-DENIED", ["/index.html"], "ref-d").pipe(
        Effect.catchTag("Lambda.CloudFrontOperationError", (err) => Effect.succeed(`caught:${err.kind}`)),
      ),
    );
    expect(recovered).toBe("caught:access_denied");

    // Promise adapter unwraps error.cause preserving exact identity (===).
    await expect(cdn.invalidate("E-QUOTA", ["/index.html"], "ref-q")).rejects.toBe(quotaErr);
    await expect(cdn.invalidate("E-BATCH", ["/index.html"], "ref-b")).rejects.toBe(batchErr);
    await expect(cdn.invalidate("E-DENIED", ["/index.html"], "ref-d")).rejects.toBe(deniedErr);
  });
});
