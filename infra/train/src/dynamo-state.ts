// The train's DynamoDB state (ADR 5098): the single-writer lock, the status the status API reads, per-PR states
// and the cycle history.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TrainAws } from "./aws.ts";
import { TrainStateError, type CycleReport } from "./train.ts";

const s = (v: string) => ({ S: v });
const n = (v: number) => ({ N: String(v) });
const DAY = 86_400;

export interface Interface {
  readonly lock: (owner: string, leaseSeconds?: number) => Effect.Effect<boolean, TrainStateError>;
  readonly release: (owner: string) => Effect.Effect<boolean, TrainStateError>;
  readonly report: (r: CycleReport) => Effect.Effect<void, TrainStateError>;
  readonly status: (fields: Record<string, unknown>) => Effect.Effect<void, TrainStateError>;
  readonly prState: (pr: number, state: string, detail: Record<string, unknown>) => Effect.Effect<void, TrainStateError>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@shrincs/train/DynamoState",
) {}

/** DynamoDB state: `lock/writer`, `status/current`, `pr#<n>/state`, `cycle/<at>`. History expires after 30 days. */
export const layer = (table: string) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const aws = yield* TrainAws.Service;

      const ttl = Effect.fnUntraced(function* (days: number) {
        const nowMs = yield* Clock.currentTimeMillis;
        return n(Math.floor(nowMs / 1000) + days * DAY);
      });

      const lock = Effect.fn("TrainHost.DynamoState.lock")(function* (owner: string, leaseSeconds = 300) {
        const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        return yield* aws.ddb("PutItem", {
          TableName: table,
          Item: { pk: s("lock"), sk: s("writer"), owner: s(owner), until: n(nowSec + leaseSeconds) },
          ConditionExpression: "attribute_not_exists(pk) OR #o = :me OR #u < :now",
          ExpressionAttributeNames: { "#o": "owner", "#u": "until" },
          ExpressionAttributeValues: { ":me": s(owner), ":now": n(nowSec) },
        }).pipe(
          Effect.as(true),
          Effect.catchTag("TrainAws.ConditionalCheckFailed", () => Effect.succeed(false)),
          Effect.mapError((cause) => new TrainStateError({ operation: "dynamo.lock", cause })),
        );
      });

      // Deletes the lock only while `owner` still holds it, so a stopping writer can never free another's lease.
      // Returns false when the lock is gone or someone else's.
      const release = Effect.fn("TrainHost.DynamoState.release")(function* (owner: string) {
        return yield* aws.ddb("DeleteItem", {
          TableName: table,
          Key: { pk: s("lock"), sk: s("writer") },
          ConditionExpression: "#o = :me",
          ExpressionAttributeNames: { "#o": "owner" },
          ExpressionAttributeValues: { ":me": s(owner) },
        }).pipe(
          Effect.as(true),
          Effect.catchTag("TrainAws.ConditionalCheckFailed", () => Effect.succeed(false)),
          Effect.mapError((cause) => new TrainStateError({ operation: "dynamo.release", cause })),
        );
      });

      const report = Effect.fn("TrainHost.DynamoState.report")(function* (r: CycleReport) {
        const expiresAt = yield* ttl(30);
        yield* aws.ddb("PutItem", {
          TableName: table,
          Item: { pk: s("cycle"), sk: s(`${r.at}`), report: s(JSON.stringify(r)), expires_at: expiresAt },
        }).pipe(Effect.mapError((cause) => new TrainStateError({ operation: "dynamo.report", cause })));
      });

      const status = Effect.fn("TrainHost.DynamoState.status")(function* (fields: Record<string, unknown>) {
        const now = yield* DateTime.now;
        yield* aws.ddb("PutItem", {
          TableName: table,
          Item: {
            pk: s("status"),
            sk: s("current"),
            status: s(JSON.stringify({ ...fields, at: DateTime.formatIso(now) })),
          },
        }).pipe(Effect.mapError((cause) => new TrainStateError({ operation: "dynamo.status", cause })));
      });

      const prState = Effect.fn("TrainHost.DynamoState.prState")(function* (
        pr: number,
        state: string,
        detail: Record<string, unknown>,
      ) {
        const now = yield* DateTime.now;
        const expiresAt = yield* ttl(30);
        yield* aws.ddb("PutItem", {
          TableName: table,
          Item: {
            pk: s(`pr#${pr}`),
            sk: s("state"),
            state: s(state),
            detail: s(JSON.stringify(detail)),
            at: s(DateTime.formatIso(now)),
            expires_at: expiresAt,
          },
        }).pipe(Effect.mapError((cause) => new TrainStateError({ operation: "dynamo.prState", cause })));
      });

      return Service.of({ lock, release, report, status, prState });
    }),
  );

export * as TrainDynamoState from "./dynamo-state.ts";
