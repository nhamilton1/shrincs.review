import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import type { Ctx } from "./context.ts";
import { readQueue } from "./internal.ts";
import { readMyLedger } from "./ops.ts";
import { readLeases } from "./snapshot.ts";
import { readTaskCatalog, readTaskCatalogPage, readTaskSummaryCounts, type TaskCatalogQuery } from "./tasks.ts";

function makeTaskReads(ctx: Ctx, sql: SqlClient.SqlClient) {
  const provideSql = Effect.provideService(SqlClient.SqlClient, sql);
  return {
    catalog: (id?: string) => readTaskCatalog(ctx, id, "public").pipe(provideSql),
    catalogPage: (query: TaskCatalogQuery) => readTaskCatalogPage(ctx, query, "public").pipe(provideSql),
    summary: () => readTaskSummaryCounts().pipe(provideSql),
    queue: readQueue(ctx).pipe(provideSql),
    leases: (selection: Parameters<typeof readLeases>[0]) => readLeases(selection).pipe(provideSql),
    ledger: (person: number) => readMyLedger(ctx, person).pipe(provideSql),
  };
}

/** HTTP read operations retain SQL and decode failures until the response boundary. */
export const TaskReads = Context.Service<ReturnType<typeof makeTaskReads>>("TaskApi.TaskReads");

/** Capture the borrowed SQLite client, never request state or query results. */
export const taskReadLayer = (ctx: Ctx) =>
  Layer.effect(TaskReads, Effect.map(SqlClient.SqlClient, (sql) => makeTaskReads(ctx, sql)));
