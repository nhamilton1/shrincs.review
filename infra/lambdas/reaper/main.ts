// Lambda entrypoint for `reaper` (Node 22, ESM; reserved concurrency 1). No GitHub access: check runs are closed by
// async-invoking result-collector. The RunningVMs metric goes out as a CloudWatch Embedded Metric Format log line
// (namespace Shrincs/Runners), so no CloudWatch SDK client or PutMetricData call is needed.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { DynamoTable } from "../lib/aws/dynamodb.ts";
import { Ec2Compute } from "../lib/aws/ec2.ts";
import { LambdaInvoker } from "../lib/aws/lambda.ts";
import { SqsQueue } from "../lib/aws/sqs.ts";
import { makeLogger, readEnv, type Logger } from "../lib/env.ts";
import type { Compute, FunctionInvoker, Queue, ScannableTable } from "../lib/ports.ts";
import { DynamoJobsTable } from "../dispatcher/jobs-table.ts";
import { makeHandler, type EventBridgeEvent } from "./handler.ts";
import type { Ec2Instance, ReaperDeps } from "./ports.ts";

export const REQUIRED_ENV = ["AWS_REGION", "JOBS_TABLE", "JOB_QUEUE_URL", "COLLECTOR_FUNCTION_NAME", "MAX_RUNNING_VMS"] as const;

export function configFromEnv(env: Record<string, string | undefined>): ReaperDeps["config"] {
  const missing = REQUIRED_ENV.filter((k) => !env[k]);
  if (missing.length) throw new Error(`reaper: missing env ${missing.join(", ")}`);
  const int = (k: string, d: number) => {
    const n = Number(env[k] ?? d);
    if (!Number.isInteger(n) || n < 0) throw new Error(`reaper: ${k} must be a non-negative integer`);
    return n;
  };
  return {
    maxRunningVms: int("MAX_RUNNING_VMS", 4),
    resultGraceSeconds: int("RESULT_GRACE_SECONDS", 300),
    checkGraceSeconds: int("CHECK_GRACE_SECONDS", 120),
    orphanGraceSeconds: int("ORPHAN_GRACE_SECONDS", 600),
  };
}

/** CloudWatch Embedded Metric Format record. */
export function emfLine(metrics: { MetricName: string; Value: number; Unit: "Count" }[], now: Date): string {
  const rec: Record<string, unknown> = {
    _aws: { Timestamp: now.getTime(), CloudWatchMetrics: [{ Namespace: "Shrincs/Runners", Dimensions: [[]], Metrics: metrics.map((m) => ({ Name: m.MetricName, Unit: m.Unit })) }] },
  };
  for (const m of metrics) rec[m.MetricName] = m.Value;
  return JSON.stringify(rec);
}

export interface ReaperPorts {
  invoker: FunctionInvoker;
  table: ScannableTable;
  compute: Compute;
  queue: Queue;
  now?: () => Date;
  logger?: Logger;
  /** Where EMF lines go (stdout in Lambda). */
  emit?: (line: string) => void;
}

/** Effect workflow for `makeReaperHandler`, using Effect `Clock` and `Effect.fn` port adapters. */
export function makeReaperHandlerEffect(env: Record<string, string | undefined>, ports: ReaperPorts) {
  const config = configFromEnv(env);
  const e = readEnv(REQUIRED_ENV, [], env);
  const log = ports.logger ?? makeLogger({ fn: "reaper" });
  const emit = ports.emit ?? ((l: string) => console.log(l));

  const describeJobInstancesEffect = Effect.fn("reaper.ec2.describeJobInstances")(function* () {
    // Discover both BuildVM (`shrincs:role=job`) and ChkVM (`shrincs:role=checker`) instances so checker VMs
    // are tracked under the same deadline, orphan sweep, and MAX_RUNNING_VMS cap enforcement.
    const [jobInstances, checkerInstances] = yield* Effect.all([
      Effect.tryPromise({
        try: () => ports.compute.describe({ tags: { "shrincs:role": "job" } }),
        catch: (error) => error,
      }),
      Effect.tryPromise({
        try: () => ports.compute.describe({ tags: { "shrincs:role": "checker" } }),
        catch: (error) => error,
      }),
    ], { concurrency: 2 });
    const seen = new Set<string>();
    const combined = [...jobInstances, ...checkerInstances].filter((i) => {
      if (seen.has(i.id)) return false;
      seen.add(i.id);
      return true;
    });
    return combined.map((i): Ec2Instance => ({
      InstanceId: i.id,
      State: { Name: i.state as Ec2Instance["State"]["Name"] },
      LaunchTime: (i.launchTime ?? new Date(0)).toISOString(),
      Tags: Object.entries(i.tags).map(([Key, Value]) => ({ Key, Value })),
    }));
  });

  const terminateInstancesEffect = Effect.fn("reaper.ec2.terminateInstances")(function* (ids: string[]) {
    yield* Effect.tryPromise({
      try: () => ports.compute.terminate(ids),
      catch: (error) => error,
    });
  });

  const sendMessageEffect = Effect.fn("reaper.sqs.sendMessage")(function* (m: { MessageBody: string; DelaySeconds: number }) {
    yield* Effect.tryPromise({
      try: () => ports.queue.send(e.JOB_QUEUE_URL, m.MessageBody, { delaySeconds: m.DelaySeconds }),
      catch: (error) => error,
    });
  });

  const invokeCollectorEffect = Effect.fn("reaper.lambda.invokeCollector")(function* (p: Record<string, unknown>) {
    yield* Effect.tryPromise({
      try: () => ports.invoker.invokeAsync(e.COLLECTOR_FUNCTION_NAME, p),
      catch: (error) => error,
    });
  });

  return Effect.fn("reaper.invoke")(function* (
    event: EventBridgeEvent,
  ): Effect.fn.Return<{ out: string[] }, unknown> {
    return yield* Clock.clockWith((clock) => Effect.gen(function* () {
      const invocationNow = ports.now ?? (() => new Date(clock.currentTimeMillisUnsafe()));
      const putMetricDataEffect = Effect.fn("reaper.metrics.putMetricData")(function* (
        m: { MetricName: string; Value: number; Unit: "Count" }[],
      ) {
        yield* Effect.try({
          try: () => emit(emfLine(m, invocationNow())),
          catch: (error) => error,
        });
      });

      const deps: ReaperDeps = {
        config,
        jobs: new DynamoJobsTable(ports.table, e.JOBS_TABLE, invocationNow),
        ec2: {
          describeJobInstances: () => Effect.runPromise(describeJobInstancesEffect()),
          terminateInstances: (ids) => Effect.runPromise(terminateInstancesEffect(ids)),
        },
        sqs: { sendMessage: (m) => Effect.runPromise(sendMessageEffect(m)) },
        invokeCollector: (p) => Effect.runPromise(invokeCollectorEffect(p)),
        putMetricData: (m) => Effect.runPromise(putMetricDataEffect(m)),
        now: invocationNow,
        log: (msg, data) => log.info(msg, data),
      };

      return yield* Effect.tryPromise({
        try: () => makeHandler(deps)(event),
        catch: (error) => error,
      });
    }));
  });
}

export function makeReaperHandler(env: Record<string, string | undefined>, ports: ReaperPorts) {
  const handleEffect = makeReaperHandlerEffect(env, ports);
  return (event: EventBridgeEvent) => Effect.runPromise(handleEffect(event));
}

let cached: ReturnType<typeof makeReaperHandler> | undefined;

export async function handler(event: EventBridgeEvent) {
  cached ??= makeReaperHandler(process.env, { invoker: new LambdaInvoker(), table: new DynamoTable(), compute: new Ec2Compute(), queue: new SqsQueue() });
  return cached(event);
}
