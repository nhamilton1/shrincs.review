// DynamoDB adapter for Table. Structured conditions (ports.ts `Condition`) are compiled to expressions with
// placeholder names/values only, so attribute names never need escaping by callers.
import { DynamoDBClient, GetItemCommand, PutItemCommand, ScanCommand, type ScanCommandOutput, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import * as Effect from "effect/Effect";
import type { Condition, Item, ScannableTable } from "../ports.ts";
import type { SdkClient } from "./sdk.ts";

export type AttributeValue =
  | { S: string } | { N: string } | { BOOL: boolean } | { NULL: true } | { L: AttributeValue[] } | { M: Record<string, AttributeValue> };

export function marshal(v: unknown): AttributeValue {
  if (v === null || v === undefined) return { NULL: true };
  if (typeof v === "string") return { S: v };
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("dynamodb: non-finite number");
    return { N: String(v) };
  }
  if (typeof v === "boolean") return { BOOL: v };
  if (Array.isArray(v)) return { L: v.map(marshal) };
  if (typeof v === "object") return { M: marshalItem(v as Item) };
  throw new Error(`dynamodb: cannot store ${typeof v}`);
}

export function marshalItem(item: Item): Record<string, AttributeValue> {
  const out: Record<string, AttributeValue> = {};
  for (const [k, v] of Object.entries(item)) if (v !== undefined) out[k] = marshal(v);
  return out;
}

export function unmarshal(a: Record<string, unknown>): unknown {
  if ("S" in a) return a.S;
  if ("N" in a) return Number(a.N);
  if ("BOOL" in a) return a.BOOL;
  if ("NULL" in a) return null;
  if ("L" in a) return (a.L as Record<string, unknown>[]).map(unmarshal);
  if ("M" in a) return unmarshalItem(a.M as Record<string, Record<string, unknown>>);
  if ("SS" in a) return a.SS;
  if ("NS" in a) return (a.NS as string[]).map(Number);
  throw new Error("dynamodb: unsupported attribute type");
}

export function unmarshalItem(rec: Record<string, Record<string, unknown>>): Item {
  const out: Item = {};
  for (const [k, v] of Object.entries(rec)) out[k] = unmarshal(v);
  return out;
}

class Expr {
  readonly names: Record<string, string> = {};
  readonly values: Record<string, AttributeValue> = {};
  private n = 0;
  name(attr: string): string {
    const p = `#n${this.n++}`;
    this.names[p] = attr;
    return p;
  }
  value(v: unknown): string {
    const p = `:v${this.n++}`;
    this.values[p] = marshal(v);
    return p;
  }
}

export function conditionExpression(cond: Condition | undefined, e: Expr): string | undefined {
  if (!cond) return undefined;
  const parts: string[] = [];
  for (const a of cond.notExists ?? []) parts.push(`attribute_not_exists(${e.name(a)})`);
  for (const a of cond.exists ?? []) parts.push(`attribute_exists(${e.name(a)})`);
  for (const [a, v] of Object.entries(cond.equals ?? {})) parts.push(`${e.name(a)} = ${e.value(v)}`);
  return parts.length ? parts.join(" AND ") : undefined;
}

const isConditionFailed = (e: unknown) => (e as Error).name === "ConditionalCheckFailedException";

export class DynamoTable implements ScannableTable {
  constructor(private readonly client: SdkClient = new DynamoDBClient({})) {}

  async get(table: string, key: Item): Promise<Item | undefined> {
    const r = await this.client.send(new GetItemCommand({ TableName: table, Key: marshalItem(key), ConsistentRead: true }));
    return r.Item ? unmarshalItem(r.Item as Record<string, Record<string, unknown>>) : undefined;
  }

  async put(table: string, item: Item, cond?: Condition): Promise<boolean> {
    const e = new Expr();
    const ConditionExpression = conditionExpression(cond, e);
    try {
      await this.client.send(new PutItemCommand({
        TableName: table, Item: marshalItem(item), ConditionExpression,
        ExpressionAttributeNames: ConditionExpression ? e.names : undefined,
        ExpressionAttributeValues: ConditionExpression && Object.keys(e.values).length ? e.values : undefined,
      }));
      return true;
    } catch (err) {
      if (isConditionFailed(err)) return false;
      throw err;
    }
  }

  async update(table: string, key: Item, change: { set?: Item; add?: Record<string, number>; remove?: string[] }, cond?: Condition): Promise<Item | undefined> {
    const e = new Expr();
    const clauses: string[] = [];
    const set = Object.entries(change.set ?? {}).map(([a, v]) => `${e.name(a)} = ${e.value(v)}`);
    if (set.length) clauses.push(`SET ${set.join(", ")}`);
    const add = Object.entries(change.add ?? {}).map(([a, v]) => `${e.name(a)} ${e.value(v)}`);
    if (add.length) clauses.push(`ADD ${add.join(", ")}`);
    const rem = (change.remove ?? []).map((a) => e.name(a));
    if (rem.length) clauses.push(`REMOVE ${rem.join(", ")}`);
    if (!clauses.length) throw new Error("dynamodb: empty update");
    const ConditionExpression = conditionExpression(cond, e);
    try {
      const r = await this.client.send(new UpdateItemCommand({
        TableName: table, Key: marshalItem(key), UpdateExpression: clauses.join(" "), ConditionExpression,
        ExpressionAttributeNames: e.names, ExpressionAttributeValues: Object.keys(e.values).length ? e.values : undefined, ReturnValues: "ALL_NEW",
      }));
      return r.Attributes ? unmarshalItem(r.Attributes as Record<string, Record<string, unknown>>) : {};
    } catch (err) {
      if (isConditionFailed(err)) return undefined;
      throw err;
    }
  }

  /** Full Scan, following LastEvaluatedKey (additive, ADR 5037). */
  async scan(table: string, opts: { limit?: number } = {}): Promise<Item[]> {
    const limit = opts.limit ?? 10_000;
    type Page = Pick<ScanCommandOutput, "LastEvaluatedKey"> & { Items?: Parameters<typeof unmarshalItem>[0][] };
    return Effect.runPromise(Effect.gen({ self: this }, function* () {
      const out: Item[] = [];
      let start: Page["LastEvaluatedKey"];
      do {
        const r = yield* Effect.tryPromise({
          try: (): Promise<Page> => this.client.send(new ScanCommand({ TableName: table, ExclusiveStartKey: start })),
          catch: (cause) => cause,
        });
        for (const it of r.Items ?? []) if (out.length < limit) out.push(unmarshalItem(it));
        start = r.LastEvaluatedKey;
      } while (start && out.length < limit);
      return out;
    }));
  }
}

export { Expr as ExpressionBuilder };
