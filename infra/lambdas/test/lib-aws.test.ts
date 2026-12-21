// AWS adapters against fake SDK clients: each fake `send` sees the real SDK command objects.
import { describe, expect, it } from "vitest";
import { CloudFrontCdn } from "../lib/aws/cloudfront.ts";
import { DynamoTable, marshalItem, unmarshalItem } from "../lib/aws/dynamodb.ts";
import { Ec2Compute } from "../lib/aws/ec2.ts";
import { KmsSigner } from "../lib/aws/kms.ts";
import { LambdaInvoker } from "../lib/aws/lambda.ts";
import { S3ObjectStore } from "../lib/aws/s3.ts";
import { describeCommand, type SdkClient } from "../lib/aws/sdk.ts";
import { CachedSecretStore } from "../lib/aws/secrets.ts";
import { SqsQueue } from "../lib/aws/sqs.ts";
import { FakeCompute, MemoryObjectStore, MemoryQueue, MemoryTable } from "../lib/fakes.ts";
import { FunctionError } from "../lib/ports.ts";

type Handler = (name: string, input: Record<string, any>) => unknown;
function sdk(h: Handler): SdkClient & { seen: { name: string; input: Record<string, any> }[] } {
  const seen: { name: string; input: Record<string, any> }[] = [];
  return {
    seen,
    async send(cmd: unknown) {
      const { name, input } = describeCommand(cmd);
      seen.push({ name, input });
      return h(name, input);
    },
  };
}
const svcErr = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

describe("S3ObjectStore", () => {
  it("conditional put sends If-None-Match: * and maps 412/409 to false", async () => {
    const keys = new Set<string>();
    let conflict = false;
    const c = sdk((name, i) => {
      if (name !== "PutObjectCommand") throw new Error(name);
      if (conflict) throw svcErr("ConditionalRequestConflict", 409);
      if (i.IfNoneMatch === "*" && keys.has(i.Key)) throw svcErr("PreconditionFailed", 412);
      keys.add(i.Key);
      return {};
    });
    const s3 = new S3ObjectStore(c);
    expect(await s3.putIfAbsent("b", "audit/d1", "{}")).toBe(true);
    expect(await s3.putIfAbsent("b", "audit/d1", "{}")).toBe(false);
    conflict = true;
    expect(await s3.putIfAbsent("b", "audit/d2", "{}")).toBe(false);
    expect(c.seen[0]!.input).toMatchObject({ Bucket: "b", Key: "audit/d1", IfNoneMatch: "*" });
  });

  it("forwards ContentEncoding on put, putIfAbsent and putIfMatch when provided", async () => {
    const c = sdk((name) => {
      if (name !== "PutObjectCommand") throw new Error(name);
      return {};
    });
    const s3 = new S3ObjectStore(c);
    await s3.put("b", "p", "{}", { contentType: "application/json", contentEncoding: "gzip" });
    expect(await s3.putIfAbsent("b", "a", "{}", { contentType: "application/json", contentEncoding: "gzip" })).toBe(true);
    expect(await s3.putIfMatch("b", "m", "{}", '"e1"', { contentType: "application/json", contentEncoding: "gzip" })).toBe(true);
    expect(c.seen[0]!.input).toMatchObject({ Key: "p", ContentEncoding: "gzip" });
    expect(c.seen[1]!.input).toMatchObject({ Key: "a", ContentEncoding: "gzip", IfNoneMatch: "*" });
    expect(c.seen[2]!.input).toMatchObject({ Key: "m", ContentEncoding: "gzip", IfMatch: '"e1"' });

    await s3.putIfAbsent("b", "a2", "{}");
    await s3.putIfMatch("b", "m2", "{}", '"e2"');
    expect(c.seen[3]!.input.ContentEncoding).toBeUndefined();
    expect(c.seen[4]!.input.ContentEncoding).toBeUndefined();
  });

  it("get maps NoSuchKey to undefined; list follows continuation tokens; other errors propagate", async () => {
    const c = sdk((name, i) => {
      if (name === "GetObjectCommand") {
        if (i.Key === "x") return { Body: { transformToByteArray: async () => new TextEncoder().encode("hi") } };
        if (i.Key === "boom") throw svcErr("AccessDenied", 403);
        throw svcErr("NoSuchKey", 404);
      }
      if (name === "ListObjectsV2Command") {
        return i.ContinuationToken ? { Contents: [{ Key: "p/2", Size: 2 }], IsTruncated: false } : { Contents: [{ Key: "p/1", Size: 1 }], IsTruncated: true, NextContinuationToken: "t" };
      }
      return {};
    });
    const s3 = new S3ObjectStore(c);
    expect((await s3.get("b", "x"))?.toString()).toBe("hi");
    expect(await s3.get("b", "y")).toBeUndefined();
    await expect(s3.get("b", "boom")).rejects.toThrow(/AccessDenied/);
    expect((await s3.list("b", "p/")).map((o) => o.key)).toEqual(["p/1", "p/2"]);
  });

  it("getVersioned returns the ETag; putIfMatch sends If-Match and maps 412/409/404 to false", async () => {
    let etag = '"v1"';
    let status: number | undefined;
    const c = sdk((name, i) => {
      if (name === "GetObjectCommand") {
        if (i.Key !== "s") throw svcErr("NoSuchKey", 404);
        return { ETag: etag, Body: { transformToByteArray: async () => new TextEncoder().encode("{}") } };
      }
      if (name === "PutObjectCommand") {
        if (status) throw svcErr(status === 412 ? "PreconditionFailed" : "X", status);
        if (i.IfMatch !== etag) throw svcErr("PreconditionFailed", 412);
        etag = '"v2"';
        return {};
      }
      throw new Error(name);
    });
    const s3 = new S3ObjectStore(c);
    expect(await s3.getVersioned("b", "s")).toEqual({ body: Buffer.from("{}"), etag: '"v1"' });
    expect(await s3.getVersioned("b", "missing")).toBeUndefined();
    expect(await s3.putIfMatch("b", "s", "{1}", '"v1"', { contentType: "application/json" })).toBe(true);
    expect(c.seen.at(-1)!.input).toMatchObject({ Bucket: "b", Key: "s", IfMatch: '"v1"', ContentType: "application/json" });
    expect(await s3.putIfMatch("b", "s", "{2}", '"v1"')).toBe(false);
    for (const s of [409, 404]) {
      status = s;
      expect(await s3.putIfMatch("b", "s", "{3}", '"v2"')).toBe(false);
    }
    status = 500;
    await expect(s3.putIfMatch("b", "s", "{4}", '"v2"')).rejects.toThrow();
  });

  it("the memory fake has the same If-Match semantics", async () => {
    const m = new MemoryObjectStore();
    expect(await m.putIfMatch("b", "k", "0", '"x"')).toBe(false);
    await m.put("b", "k", "1");
    const v = (await m.getVersioned("b", "k"))!;
    expect(await m.putIfMatch("b", "k", "2", v.etag)).toBe(true);
    expect(await m.putIfMatch("b", "k", "3", v.etag)).toBe(false);
    expect((await m.get("b", "k"))?.toString()).toBe("2");
  });

  it("the memory fake has the same putIfAbsent semantics", async () => {
    const m = new MemoryObjectStore();
    expect(await m.putIfAbsent("b", "k", "1")).toBe(true);
    expect(await m.putIfAbsent("b", "k", "2")).toBe(false);
    expect((await m.get("b", "k"))?.toString()).toBe("1");
  });

  it("deleteIfMatch sends If-Match and maps 412/409/404 to false; deleteBatch chunks 1000 keys and surfaces Errors", async () => {
    let etag = '"v1"';
    let failBatch = false;
    const c = sdk((name, i) => {
      if (name === "DeleteObjectCommand") {
        if (i.IfMatch !== etag) throw svcErr("PreconditionFailed", 412);
        etag = "";
        return {};
      }
      if (name === "DeleteObjectsCommand") {
        if (failBatch) return { Errors: [{ Key: "k/1", Code: "AccessDenied" }] };
        return {};
      }
      throw new Error(name);
    });
    const s3 = new S3ObjectStore(c);
    expect(await s3.deleteIfMatch("b", "lock", '"wrong"')).toBe(false);
    expect(await s3.deleteIfMatch("b", "lock", '"v1"')).toBe(true);
    expect(c.seen[1]!.input).toMatchObject({ Bucket: "b", Key: "lock", IfMatch: '"v1"' });

    const keys = Array.from({ length: 1250 }, (_, idx) => `site/p-${idx}.html`);
    await s3.deleteBatch("b", keys);
    const batches = c.seen.filter((s) => s.name === "DeleteObjectsCommand");
    expect(batches).toHaveLength(2);
    expect(batches[0]!.input.Delete.Objects).toHaveLength(1000);
    expect(batches[1]!.input.Delete.Objects).toHaveLength(250);
    expect(batches[0]!.input.Delete.Quiet).toBe(true);

    failBatch = true;
    await expect(s3.deleteBatch("b", ["k/1"])).rejects.toThrow(/DeleteObjects failed/);
  });
});

describe("SqsQueue", () => {
  it("sends, batches in chunks of 10 with failure indices, receives and deletes", async () => {
    const c = sdk((name, i) => {
      if (name === "SendMessageCommand") return { MessageId: "m1" };
      if (name === "SendMessageBatchCommand") return { Failed: i.Entries.length === 10 ? [{ Id: "3" }] : [] };
      if (name === "ReceiveMessageCommand") return { Messages: [{ MessageId: "a", ReceiptHandle: "rh", Body: "{}" }] };
      if (name === "DeleteMessageBatchCommand") return { Failed: [] };
      return {};
    });
    const q = new SqsQueue(c);
    expect(await q.send("u", "{}", { delaySeconds: 5 })).toBe("m1");
    expect(c.seen[0]!.input).toMatchObject({ QueueUrl: "u", MessageBody: "{}", DelaySeconds: 5 });
    expect(await q.sendBatch("u", Array.from({ length: 12 }, (_, i) => String(i)))).toEqual({ failed: [3] });
    expect(c.seen.filter((s) => s.name === "SendMessageBatchCommand").map((s) => s.input.Entries.length)).toEqual([10, 2]);
    expect(c.seen[2]!.input.Entries[0].Id).toBe("10");
    expect(await q.receive("u", { max: 50 })).toEqual([{ id: "a", receiptHandle: "rh", body: "{}", attributes: undefined }]);
    expect(c.seen.at(-1)!.input.MaxNumberOfMessages).toBe(10);
    await q.delete("u", "rh");
    expect(await q.deleteBatch("u", ["a", "b"])).toEqual({ failed: [] });
  });

  it("memory fake round-trips", async () => {
    const q = new MemoryQueue();
    await q.send("u", '{"a":1}');
    const [m] = await q.receive("u");
    expect(q.json("u")).toEqual([{ a: 1 }]);
    await q.delete("u", m!.receiptHandle);
    expect(q.json("u")).toEqual([]);
  });
});

describe("CachedSecretStore", () => {
  it("caches with a TTL and coalesces concurrent reads", async () => {
    let now = 0;
    const c = sdk(() => ({ SecretString: "s3cr3t" }));
    const s = new CachedSecretStore(c, 1000, { now: () => new Date(now) });
    const [a, b] = await Promise.all([s.getString("arn:1"), s.getString("arn:1")]);
    expect([a, b]).toEqual(["s3cr3t", "s3cr3t"]);
    expect(c.seen.length).toBe(1);
    now = 999;
    await s.getString("arn:1");
    expect(c.seen.length).toBe(1);
    now = 1000;
    await s.getString("arn:1");
    expect(c.seen.length).toBe(2);
    expect(c.seen[0]!.input).toEqual({ SecretId: "arn:1" });
  });

  it("rejects empty secrets", async () => {
    await expect(new CachedSecretStore(sdk(() => ({})), 1000).getString("arn:2")).rejects.toThrow(/empty/);
  });
});

describe("KmsSigner", () => {
  it("signs RAW messages with RSASSA_PKCS1_V1_5_SHA_256", async () => {
    const c = sdk(() => ({ Signature: new Uint8Array([1, 2, 3]) }));
    expect([...(await new KmsSigner(c).signRs256("alias/k", Buffer.from("abc")))]).toEqual([1, 2, 3]);
    expect(c.seen[0]!.input).toMatchObject({ KeyId: "alias/k", MessageType: "RAW", SigningAlgorithm: "RSASSA_PKCS1_V1_5_SHA_256" });
    await expect(new KmsSigner(c).signRs256("k", Buffer.alloc(5000))).rejects.toThrow(/RAW limit/);
  });
});

describe("LambdaInvoker", () => {
  it("JSON request/response, FunctionError surfaced, async uses InvocationType Event", async () => {
    const c = sdk((_n, i) => {
      if (i.InvocationType === "Event") return { StatusCode: 202 };
      const p = JSON.parse(Buffer.from(i.Payload).toString());
      if (p.fail) return { StatusCode: 200, FunctionError: "Unhandled", Payload: Buffer.from(JSON.stringify({ errorType: "Error", errorMessage: "nope", trace: ["x"] })) };
      return { StatusCode: 200, Payload: Buffer.from(JSON.stringify({ echo: p })) };
    });
    const l = new LambdaInvoker(c);
    expect(await l.invoke("fn", { a: 1 })).toEqual({ echo: { a: 1 } });
    const e = (await l.invoke("fn", { fail: true }).catch((x: unknown) => x)) as FunctionError;
    expect(e).toBeInstanceOf(FunctionError);
    expect(e.kind).toBe("Unhandled");
    expect(e.payload).toEqual({ errorType: "Error", errorMessage: "nope" });
    await l.invokeAsync("fn", { b: 2 });
    expect(c.seen.at(-1)!.input).toMatchObject({ FunctionName: "fn", InvocationType: "Event" });
  });
});

describe("Ec2Compute", () => {
  it("runs with a launch template, tags instance and volume, base64 user data; terminates and describes", async () => {
    const c = sdk((name, i) => {
      if (name === "RunInstancesCommand") return { Instances: [{ InstanceId: "i-1" }] };
      if (name === "TerminateInstancesCommand") return {};
      if (name === "DescribeInstancesCommand") {
        return i.NextToken
          ? { Reservations: [{ Instances: [{ InstanceId: "i-2", State: { Name: "terminated" }, Tags: [] }] }] }
          : { Reservations: [{ Instances: [{ InstanceId: "i-1", State: { Name: "running" }, Tags: [{ Key: "shrincs:role", Value: "job" }] }] }], NextToken: "n" };
      }
      return {};
    });
    const ec2 = new Ec2Compute(c);
    expect(await ec2.runInstance({ launchTemplate: { id: "lt-1" }, market: "spot", tags: { "shrincs:role": "job" }, userData: "#!/bin/sh\n", subnetId: "subnet-1" })).toBe("i-1");
    const run = c.seen[0]!.input;
    expect(run.LaunchTemplate).toEqual({ LaunchTemplateId: "lt-1", LaunchTemplateName: undefined, Version: "$Default" });
    expect(run.TagSpecifications.map((t: { ResourceType: string }) => t.ResourceType)).toEqual(["instance", "volume"]);
    expect(Buffer.from(run.UserData, "base64").toString()).toBe("#!/bin/sh\n");
    expect(run.InstanceMarketOptions.MarketType).toBe("spot");
    expect(run.InstanceInitiatedShutdownBehavior).toBe("terminate");
    await expect(ec2.runInstance({ launchTemplate: {}, tags: {} })).rejects.toThrow(/launch template/);
    await ec2.terminate(["i-1"]);
    await ec2.terminate([]);
    expect(c.seen.filter((s) => s.name === "TerminateInstancesCommand").length).toBe(1);
    const d = await ec2.describe({ tags: { "shrincs:role": "job" }, states: ["running"] });
    expect(d.map((x) => [x.id, x.state])).toEqual([["i-1", "running"], ["i-2", "terminated"]]);
    expect(c.seen.find((s) => s.name === "DescribeInstancesCommand")!.input.Filters).toEqual([{ Name: "tag:shrincs:role", Values: ["job"] }, { Name: "instance-state-name", Values: ["running"] }]);
  });

  it("fake compute tracks state", async () => {
    const f = new FakeCompute();
    const id = await f.runInstance({ launchTemplate: { id: "lt" }, tags: { "shrincs:role": "job" } });
    await f.terminate([id]);
    expect((await f.describe({ states: ["terminated"] })).map((i) => i.id)).toEqual([id]);
  });
});

describe("DynamoTable", () => {
  it("marshals plain values and compiles structured conditions to placeholder expressions", async () => {
    const c = sdk((name, i) => {
      if (name === "PutItemCommand" && i.Item.pk.S === "taken") throw Object.assign(new Error("x"), { name: "ConditionalCheckFailedException" });
      if (name === "GetItemCommand") return { Item: marshalItem({ pk: "a", n: 2, ok: true, tags: ["x"], m: { y: null } }) };
      if (name === "UpdateItemCommand") return { Attributes: marshalItem({ pk: "a", state: "DONE", n: 3 }) };
      return {};
    });
    const t = new DynamoTable(c);
    expect(await t.put("jobs", { pk: "new", state: "RUNNING" }, { notExists: ["pk"] })).toBe(true);
    expect(c.seen[0]!.input.ConditionExpression).toBe("attribute_not_exists(#n0)");
    expect(c.seen[0]!.input.ExpressionAttributeNames).toEqual({ "#n0": "pk" });
    expect(await t.put("jobs", { pk: "taken" }, { notExists: ["pk"] })).toBe(false);
    expect(await t.get("jobs", { pk: "a" })).toEqual({ pk: "a", n: 2, ok: true, tags: ["x"], m: { y: null } });
    expect(await t.update("jobs", { pk: "a" }, { set: { state: "DONE" }, add: { n: 1 } }, { equals: { state: "RUNNING" } })).toEqual({ pk: "a", state: "DONE", n: 3 });
    const u = c.seen.at(-1)!.input;
    expect(u.UpdateExpression).toBe("SET #n0 = :v1 ADD #n2 :v3");
    expect(u.ConditionExpression).toBe("#n4 = :v5");
    expect(u.ExpressionAttributeValues[":v5"]).toEqual({ S: "RUNNING" });
  });

  it("round-trips marshal/unmarshal and the memory fake evaluates the same conditions", async () => {
    const item = { pk: "k", a: [1, "b", { c: false }], d: null };
    expect(unmarshalItem(marshalItem(item) as never)).toEqual(item);
    const m = new MemoryTable({ jobs: ["pk"] });
    expect(await m.put("jobs", { pk: "1", state: "RUNNING" }, { notExists: ["pk"] })).toBe(true);
    expect(await m.put("jobs", { pk: "1", state: "X" }, { notExists: ["pk"] })).toBe(false);
    expect(await m.update("jobs", { pk: "1" }, { set: { state: "DONE" } }, { equals: { state: "QUEUED" } })).toBeUndefined();
    expect(await m.update("jobs", { pk: "1" }, { set: { state: "DONE" }, add: { tries: 1 } }, { equals: { state: "RUNNING" } })).toEqual({ pk: "1", state: "DONE", tries: 1 });
  });
});

describe("CloudFrontCdn", () => {
  it("creates an invalidation with quantity and caller reference", async () => {
    const c = sdk(() => ({ Invalidation: { Id: "I1" } }));
    expect(await new CloudFrontCdn(c).invalidate("E1", ["/index.html", "/*"], "ref-1")).toBe("I1");
    expect(c.seen[0]!.input).toEqual({ DistributionId: "E1", InvalidationBatch: { CallerReference: "ref-1", Paths: { Quantity: 2, Items: ["/index.html", "/*"] } } });
    await expect(new CloudFrontCdn(c).invalidate("E1", ["x"])).rejects.toThrow(/start with/);
  });
});
