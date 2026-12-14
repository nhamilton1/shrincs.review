import { expect, it } from "vitest";
import { reconcile, reconcileOnce, ReconcilerRunError } from "../reconciler/handler.ts";
import { RedeliveryRefusedError, type HookDelivery, type ReconcilerDeps } from "../reconciler/ports.ts";

const now = "2026-12-14T12:00:00.000Z";
const pending: HookDelivery = {
  id: "9007199254740993", guid: "pending", delivered_at: "2026-12-14T11:00:00.000Z",
  status_code: 500, redelivery: false, event: "pull_request", action: "opened",
};

function scanFixture(listHookDeliveries: ReconcilerDeps["broker"]["listHookDeliveries"]) {
  const calls: string[] = [];
  const writes: string[] = [];
  const deps: ReconcilerDeps = {
    config: { lookbackHours: 24, maxPages: 8, maxRedeliveriesPerRun: 5, maxResyncPerRun: 5, pageSize: 100 },
    checkpoint: {
      getObject: async () => writes.at(-1) ?? JSON.stringify({
        version: 1, redelivered: {}, pending: [pending], scanned_at: "2026-12-14T11:45:00.000Z", backfill_cursor: "history",
      }),
      putObject: async (body) => { calls.push("save"); writes.push(body); },
    },
    broker: {
      listHookDeliveries,
      redeliverHookDelivery: async (id) => { calls.push(id); },
      listIssues: async () => [{ number: 42, pull_request: {} }],
    },
    taskApiReachable: async () => true,
    invokeHygiene: async () => { calls.push("hygiene"); },
    now: () => new Date(now),
    log: () => {},
  };
  return { deps, calls, writes };
}

it("spends the broker page count and switches to history only past the one-minute overlap", async () => {
  const requests: { remainingPages: number; cursor?: string }[] = [];
  const { deps, writes } = scanFixture(async (q) => {
    requests.push(q);
    const at = q.cursor ? "11:43:59.999" : "11:44:00.000";
    return {
      deliveries: [{ ...pending, delivered_at: `2026-12-14T${at}Z`, status_code: 200 }],
      pages: Math.min(q.remainingPages, q.cursor ? 2 : 5), next_cursor: q.cursor ? "older" : "overlap",
    };
  });
  deps.remainingMs = () => 90_000;
  expect(await reconcile(deps)).toMatchObject({ deliveries_scanned: 3, delivery_scan_truncated: true, redelivered: [] });
  expect(requests).toEqual([{ remainingPages: 8 }, { remainingPages: 3, cursor: "overlap" }, { remainingPages: 1, cursor: "history" }]);
  expect(JSON.parse(writes[0]!)).toMatchObject({ scanned_at: now, backfill_cursor: "older", pending: [] });
});

it.each([
  ["stuck cursor", "Error: reconciler: delivery cursor did not advance"],
  ["listHookDeliveries rejection", "undefined"],
  ["synchronous listHookDeliveries throw", "null"],
  ["remainingMs throw", "Error: budget unavailable"],
])("resets the scan on %s and preserves pending work", async (failure, reason) => {
  const { deps, calls, writes } = scanFixture(({ cursor }) => {
    if (!cursor) return Promise.resolve({ deliveries: [{ ...pending, status_code: 200 }], next_cursor: "next" });
    if (failure === "listHookDeliveries rejection") return Promise.reject(undefined);
    if (failure === "synchronous listHookDeliveries throw") throw null;
    return Promise.resolve({ deliveries: [], next_cursor: cursor });
  });
  let first = true;
  deps.remainingMs = () => {
    if (first && failure === "remainingMs throw") {
      first = false;
      throw new Error("budget unavailable");
    }
    return 100_000;
  };
  const result = await reconcileOnce(deps);
  expect(result.errors).toEqual([`list-deliveries: ${reason}`]);
  expect(calls).toEqual(["hygiene", "save"]);
  expect(writes.map((body) => JSON.parse(body))).toEqual([{
    version: 1, redelivered: {}, pending: [pending], resynced: { 42: now }, last_run: now,
  }]);
  deps.broker.listHookDeliveries = async () => ({ deliveries: [] });
  expect((await reconcile(deps)).redelivered).toEqual(["pending"]);
  expect(calls).toEqual(["hygiene", "save", pending.id, "save"]);
});

it("keeps synchronous GitHub refusals distinct from a broker outage and fails after saving", async () => {
  const fresh = { ...pending, id: "2", guid: "fresh" };
  const { deps, calls, writes } = scanFixture(async () => ({ deliveries: [fresh] }));
  deps.broker.redeliverHookDelivery = (id) => {
    calls.push(id);
    throw new RedeliveryRefusedError(id, id === pending.id ? 503 : 410);
  };
  await expect(reconcile(deps)).rejects.toBeInstanceOf(ReconcilerRunError);
  expect(calls).toEqual([pending.id, fresh.id, "hygiene", "save"]);
  expect(JSON.parse(writes[0]!)).toMatchObject({ redelivered: { fresh: now }, pending: [pending] });
});

it("lets a falsey checkpoint failure override a synchronous run failure exactly once", async () => {
  const { deps, calls } = scanFixture(async () => ({ deliveries: [] }));
  deps.taskApiReachable = () => { throw new Error("probe failed"); };
  deps.checkpoint.putObject = () => { calls.push("save"); return Promise.reject(false); };
  await expect(reconcile(deps)).rejects.toBe(false);
  expect(calls).toEqual([pending.id, "save"]);
});
