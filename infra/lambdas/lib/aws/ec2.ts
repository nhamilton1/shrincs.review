// EC2 adapter for Compute (job VMs, 03 §2.3 B). RunInstances always uses a launch template and tags both the
// instance and its volumes at create (the dispatcher's IAM requires request tags; `shrincs:role=job`).
import { DescribeInstancesCommand, EC2Client, RunInstancesCommand, TerminateInstancesCommand, type _InstanceType } from "@aws-sdk/client-ec2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Compute, InstanceInfo, RunInstancesInput } from "../ports.ts";
import { httpStatus, type SdkClient } from "./sdk.ts";

/** Closed classification of EC2 SDK and adapter error kinds. */
export type Ec2ErrorKind =
  | "invalid_input"
  | "missing_instance_id"
  | "insufficient_capacity"
  | "not_found"
  | "throttled"
  | "unauthorized"
  | "invalid_parameter"
  | "unknown";

/** Typed EC2 operation error carrying operation context, classified kind, and original cause. */
export class Ec2OperationError extends Schema.TaggedError<Ec2OperationError>()(
  "Lambda.Ec2OperationError",
  {
    operation: Schema.String,
    kind: Schema.Literals([
      "invalid_input",
      "missing_instance_id",
      "insufficient_capacity",
      "not_found",
      "throttled",
      "unauthorized",
      "invalid_parameter",
      "unknown",
    ]),
    status: Schema.optionalKey(Schema.Number),
    cause: Schema.Defect(),
  },
) {}

/** Classifies an EC2 SDK error by error code/name and HTTP status code. */
export function classifyEc2Error(error: unknown): Ec2ErrorKind {
  const status = httpStatus(error);
  const code =
    typeof error === "object" && error !== null
      ? ("Code" in error && typeof error.Code === "string" && error.Code.length > 0
          ? error.Code
          : "name" in error && typeof error.name === "string" && error.name.length > 0
            ? error.name
            : undefined)
      : undefined;
  if (
    code === "InsufficientInstanceCapacity"
    || code === "InsufficientCapacity"
    || code === "MaxSpotInstanceCountExceeded"
    || code === "SpotMaxPriceTooLow"
    || code === "InstanceLimitExceeded"
  ) {
    return "insufficient_capacity";
  }
  if (
    code === "InvalidInstanceID.NotFound"
    || code === "InvalidLaunchTemplateId.NotFound"
    || code === "InvalidLaunchTemplateName.NotFoundException"
    || code === "InvalidSubnetID.NotFound"
    || code === "InvalidGroup.NotFound"
    || status === 404
  ) {
    return "not_found";
  }
  if (code === "RequestLimitExceeded" || code === "Throttling" || code === "ThrottlingException" || status === 429) {
    return "throttled";
  }
  if (code === "UnauthorizedOperation" || code === "AccessDenied" || code === "AccessDeniedException" || status === 403) {
    return "unauthorized";
  }
  if (
    code === "InvalidParameterValue"
    || code === "InvalidParameterCombination"
    || code === "MissingParameter"
    || code === "InvalidInstanceID.Malformed"
  ) {
    return "invalid_parameter";
  }
  return "unknown";
}

function toEc2OperationError(
  operation: string,
  cause: unknown,
  kind: Ec2ErrorKind = classifyEc2Error(cause),
): Ec2OperationError {
  const status = httpStatus(cause);
  return new Ec2OperationError({
    operation,
    kind,
    ...(status !== undefined ? { status } : {}),
    cause,
  });
}

function sendEc2Command<A>(
  operation: string,
  run: () => Promise<A>,
): Effect.Effect<A, Ec2OperationError> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => toEc2OperationError(operation, cause),
  });
}

// Promise callers inspect the exact original SDK or validation errors.
function runEc2Promise<A>(effect: Effect.Effect<A, Ec2OperationError>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.mapError((error) => error.cause)));
}

/** Effect-first EC2 compute operations with typed Ec2OperationError failures. */
export interface Ec2ComputeEffect {
  runInstanceEffect(input: RunInstancesInput): Effect.Effect<string, Ec2OperationError>;
  terminateEffect(instanceIds: string[]): Effect.Effect<void, Ec2OperationError>;
  describeEffect(q: { ids?: string[]; tags?: Record<string, string>; states?: string[] }): Effect.Effect<InstanceInfo[], Ec2OperationError>;
}

/** Builds Effect-first EC2 compute operations backed by the given SDK client. */
export function makeEc2ComputeEffect(client: SdkClient = new EC2Client({})): Ec2ComputeEffect {
  const runInstanceEffect = Effect.fn("Ec2Compute.runInstance")(function* (input: RunInstancesInput) {
    if (!input.launchTemplate.id && !input.launchTemplate.name) {
      return yield* toEc2OperationError("Ec2Compute.runInstance", new Error("ec2: launch template id or name required"), "invalid_input");
    }
    const ni = input.networkInterface;
    if (ni && input.subnetId) {
      return yield* toEc2OperationError("Ec2Compute.runInstance", new Error("ec2: subnetId and networkInterface are mutually exclusive"), "invalid_input");
    }
    if (ni && (!ni.subnetId || ni.securityGroupIds.length === 0)) {
      return yield* toEc2OperationError("Ec2Compute.runInstance", new Error("ec2: networkInterface needs a subnet and security groups"), "invalid_input");
    }
    const Tags = Object.entries(input.tags).map(([Key, Value]) => ({ Key, Value }));
    const r = yield* sendEc2Command(
      "Ec2Compute.runInstance",
      () => client.send(new RunInstancesCommand({
        MinCount: 1,
        MaxCount: 1,
        LaunchTemplate: { LaunchTemplateId: input.launchTemplate.id, LaunchTemplateName: input.launchTemplate.name, Version: input.launchTemplate.version ?? "$Default" },
        SubnetId: input.subnetId,
        NetworkInterfaces: ni
          ? [{ DeviceIndex: 0, SubnetId: ni.subnetId, Groups: ni.securityGroupIds, AssociatePublicIpAddress: false, DeleteOnTermination: true }]
          : undefined,
        InstanceType: input.instanceType as _InstanceType | undefined,
        InstanceMarketOptions: input.market === "spot" ? { MarketType: "spot", SpotOptions: { SpotInstanceType: "one-time", InstanceInterruptionBehavior: "terminate" } } : undefined,
        InstanceInitiatedShutdownBehavior: "terminate",
        UserData: input.userData === undefined ? undefined : Buffer.from(input.userData, "utf8").toString("base64"),
        ClientToken: input.clientToken,
        TagSpecifications: [{ ResourceType: "instance", Tags }, { ResourceType: "volume", Tags }],
      })),
    );
    const id = (r.Instances as { InstanceId?: string }[] | undefined)?.[0]?.InstanceId;
    if (!id) {
      return yield* toEc2OperationError("Ec2Compute.runInstance", new Error("ec2: RunInstances returned no instance"), "missing_instance_id");
    }
    return id;
  });

  const terminateEffect = Effect.fn("Ec2Compute.terminate")(function* (instanceIds: string[]) {
    if (instanceIds.length === 0) return;
    yield* sendEc2Command(
      "Ec2Compute.terminate",
      () => client.send(new TerminateInstancesCommand({ InstanceIds: instanceIds })),
    );
  });

  const describeEffect = Effect.fn("Ec2Compute.describe")(function* (q: { ids?: string[]; tags?: Record<string, string>; states?: string[] }) {
    const Filters = [
      ...Object.entries(q.tags ?? {}).map(([k, v]) => ({ Name: `tag:${k}`, Values: [v] })),
      ...(q.states?.length ? [{ Name: "instance-state-name", Values: q.states }] : []),
    ];
    const out: InstanceInfo[] = [];
    let NextToken: string | undefined;
    do {
      const r = yield* sendEc2Command(
        "Ec2Compute.describe",
        () => client.send(new DescribeInstancesCommand({ InstanceIds: q.ids, Filters: Filters.length ? Filters : undefined, NextToken })),
      );
      for (const res of (r.Reservations ?? []) as { Instances?: Record<string, any>[] }[]) {
        for (const i of res.Instances ?? []) {
          const tags: Record<string, string> = {};
          for (const t of (i.Tags ?? []) as { Key?: string; Value?: string }[]) if (t.Key) tags[t.Key] = t.Value ?? "";
          out.push({ id: String(i.InstanceId), state: String(i.State?.Name ?? "unknown"), launchTime: i.LaunchTime as Date | undefined, tags, privateIp: i.PrivateIpAddress as string | undefined });
        }
      }
      NextToken = r.NextToken as string | undefined;
    } while (NextToken);
    return out;
  });

  return {
    runInstanceEffect,
    terminateEffect,
    describeEffect,
  };
}

/** EC2 adapter implementing the Compute port with Effect-first internals and Promise compatibility. */
export class Ec2Compute implements Compute, Ec2ComputeEffect {
  private readonly ops: Ec2ComputeEffect;

  readonly runInstanceEffect: Ec2ComputeEffect["runInstanceEffect"];
  readonly terminateEffect: Ec2ComputeEffect["terminateEffect"];
  readonly describeEffect: Ec2ComputeEffect["describeEffect"];

  constructor(client: SdkClient = new EC2Client({})) {
    this.ops = makeEc2ComputeEffect(client);
    this.runInstanceEffect = this.ops.runInstanceEffect;
    this.terminateEffect = this.ops.terminateEffect;
    this.describeEffect = this.ops.describeEffect;
  }

  runInstance(input: RunInstancesInput): Promise<string> {
    return runEc2Promise(this.runInstanceEffect(input));
  }

  terminate(instanceIds: string[]): Promise<void> {
    return runEc2Promise(this.terminateEffect(instanceIds));
  }

  describe(q: { ids?: string[]; tags?: Record<string, string>; states?: string[] }): Promise<InstanceInfo[]> {
    return runEc2Promise(this.describeEffect(q));
  }
}
