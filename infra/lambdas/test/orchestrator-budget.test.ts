import { describe, expect, it } from "vitest";
import { BudgetGuard, budgetLimits, ledgerKeys, MemoryLedgerStore, usdToMicros, type BudgetLimits } from "../orchestrator/budget.ts";
import { DynamoLedgerStore, toTransactItem, type DynamoClient, type TransactItem } from "../orchestrator/dynamo.ts";
import { ORCHESTRATOR_POLICY } from "../orchestrator/policy.ts";
import { actualMicros, ModelGateway, worstCaseMicros, type ModelProvider, type ModelRequest, type ModelResponse } from "../orchestrator/providers.ts";

const T0 = new Date("2026-12-10T12:00:00Z");
const clock = (d: Date) => () => d;
const LIM: BudgetLimits = { monthlyCap: 1_000_000, dailyAllowance: 500_000, runCeiling: 200_000 };
const committed = async (s: MemoryLedgerStore, k: { pk: string; sk: string }) => Number((await s.get(k))?.committed ?? 0);
const tick = () => new Promise<void>((r) => setTimeout(r, Math.floor(Math.random() * 3)));

class FakeProvider implements ModelProvider {
  readonly name = "bedrock" as const;
  readonly model = "us.anthropic.claude-opus-5-5";
  calls = 0;
  constructor(private readonly reply: (req: ModelRequest) => ModelResponse | Error = () => ({ text: "{}", usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, stopReason: "end_turn" })) {}
  async complete(req: ModelRequest): Promise<ModelResponse> {
    this.calls++;
    const r = this.reply(req);
    if (r instanceof Error) throw r;
    return r;
  }
}

const shares = Object.fromEntries(Object.entries(ORCHESTRATOR_POLICY.sub_passes).map(([k, v]) => [k, v.spend_share])) as Record<keyof typeof ORCHESTRATOR_POLICY.sub_passes, number>;
const PRICES = ORCHESTRATOR_POLICY.prices_usd_per_mtok;

describe("budget limits from policy", () => {
  it("per-run ceiling is monthly cap / 2,300; daily $33; monthly $1,000", () => {
    const l = budgetLimits(ORCHESTRATOR_POLICY.budget);
    expect(l.monthlyCap).toBe(1_000_000_000);
    expect(l.dailyAllowance).toBe(33_000_000);
    expect(l.runCeiling).toBe(Math.floor(1_000_000_000 / 2300)); // $0.434782
    // 72 passes a day for 31 days (2,232 runs) at the full ceiling stay under the monthly cap (01 §17 row 21).
    expect(l.runCeiling * 2232).toBeLessThanOrEqual(l.monthlyCap);
  });
});

describe("BudgetGuard reserve/settle", () => {
  it("reserves against run, day and month together and settles smaller actual cost", async () => {
    const s = new MemoryLedgerStore();
    const g = new BudgetGuard(s, LIM, clock(T0), "n1");
    const r = await g.reserve("run-a", "c1", 150_000);
    expect(r.ok).toBe(true);
    expect(await committed(s, ledgerKeys.run("run-a"))).toBe(150_000);
    expect(await committed(s, ledgerKeys.day("2026-12-10"))).toBe(150_000);
    expect(await committed(s, ledgerKeys.month("2026-12"))).toBe(150_000);
    if (!r.ok) return;
    const st = await g.settle(r.reservation, 40_000);
    expect(st).toEqual({ outcome: "settled", overrun: 0 });
    expect(await committed(s, ledgerKeys.run("run-a"))).toBe(40_000);
    expect(await committed(s, ledgerKeys.month("2026-12"))).toBe(40_000);
    expect((await s.get(ledgerKeys.call("run-a", "c1")))?.state).toBe("settled");
  });

  it("settles a larger actual cost in full (never refused) and then refuses further reservations", async () => {
    const s = new MemoryLedgerStore();
    const g = new BudgetGuard(s, LIM, clock(T0), "n1");
    const r = await g.reserve("run-a", "c1", 150_000);
    if (!r.ok) throw new Error("reserve");
    expect(await g.settle(r.reservation, 230_000)).toEqual({ outcome: "settled", overrun: 80_000 });
    expect(await committed(s, ledgerKeys.run("run-a"))).toBe(230_000); // above the ceiling: real spend is recorded
    expect(await g.reserve("run-a", "c2", 1)).toEqual({ ok: false, reason: "run-ceiling" });
  });

  it("refuses each limit with its reason and writes nothing", async () => {
    const s = new MemoryLedgerStore();
    const g = new BudgetGuard(s, LIM, clock(T0), "n1");
    expect(await g.reserve("r", "c", 200_001)).toEqual({ ok: false, reason: "run-ceiling" });
    for (let i = 0; i < 2; i++) expect((await g.reserve(`r${i}`, "c", 200_000)).ok).toBe(true);
    expect(await g.reserve("r9", "c", 100_001)).toEqual({ ok: false, reason: "daily-allowance" });
    const next = new BudgetGuard(s, LIM, clock(new Date("2026-12-11T00:00:01Z")), "n2");
    for (let i = 0; i < 2; i++) expect((await next.reserve(`s${i}`, "c", 200_000)).ok).toBe(true);
    const third = new BudgetGuard(s, LIM, clock(new Date("2026-12-12T08:00:00Z")), "n3");
    expect((await third.reserve("t0", "c", 200_000)).ok).toBe(true); // month exactly at the cap: allowed
    expect(await third.reserve("t1", "c", 1)).toEqual({ ok: false, reason: "monthly-cap" });
    expect(await committed(s, ledgerKeys.month("2026-12"))).toBe(1_000_000);
  });

  it("rejects non-integer, zero and negative amounts", async () => {
    const g = new BudgetGuard(new MemoryLedgerStore(), LIM, clock(T0), "n");
    for (const a of [0, -1, 1.5, Number.NaN]) expect((await g.reserve("r", "c", a)).ok).toBe(false);
    await expect(g.settle({ runId: "r", callId: "c", amount: 1, month: "2026-12", day: "2026-12-10" }, -1)).rejects.toThrow();
  });

  it("concurrent runs never push the monthly cap over (race)", async () => {
    const s = new MemoryLedgerStore();
    s.beforeTransact = tick;
    const lim: BudgetLimits = { monthlyCap: 1_000_000, dailyAllowance: 1_000_000, runCeiling: 1_000_000 };
    const results = await Promise.all(Array.from({ length: 60 }, (_, i) => new BudgetGuard(s, lim, clock(T0), `n${i}`).reserve(`run-${i}`, "c1", 70_000)));
    const ok = results.filter((r) => r.ok).length;
    expect(ok).toBe(Math.floor(1_000_000 / 70_000)); // 14
    expect(await committed(s, ledgerKeys.month("2026-12"))).toBe(ok * 70_000);
    expect(await committed(s, ledgerKeys.month("2026-12"))).toBeLessThanOrEqual(1_000_000);
  });

  it("concurrent calls inside one run never pass the per-run ceiling", async () => {
    const s = new MemoryLedgerStore();
    s.beforeTransact = tick;
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => new BudgetGuard(s, LIM, clock(T0), `n${i}`).reserve("run-x", `c${i}`, 30_000)));
    expect(results.filter((r) => r.ok).length).toBe(6);
    expect(await committed(s, ledgerKeys.run("run-x"))).toBe(180_000);
  });

  it("a naive read-then-write ledger would overspend under the same interleaving (control)", async () => {
    // Shows that the race test can detect a non-atomic implementation.
    const s = new MemoryLedgerStore();
    let total = 0;
    await Promise.all(Array.from({ length: 30 }, async () => {
      const seen = total;
      await tick();
      if (seen + 70_000 <= 1_000_000) total += 70_000;
    }));
    expect(total).toBeGreaterThan(1_000_000);
    expect(s.items.size).toBe(0);
  });

  it("a lost response on reserve is recognised by the nonce and counted once", async () => {
    const s = new MemoryLedgerStore();
    s.loseResponses = 1;
    const g = new BudgetGuard(s, LIM, clock(T0), "n1");
    const r = await g.reserve("run-a", "c1", 50_000);
    expect(r.ok).toBe(true);
    expect(s.transactCalls).toBe(1);
    expect(await committed(s, ledgerKeys.run("run-a"))).toBe(50_000);
  });

  it.each(["reserve", "settle"])("retries %s before the next event-loop turn", async (operation) => {
    let writes = 0;
    let nextTurn = false;
    const g = new BudgetGuard({
      async transact() {
        writes++;
        if (writes === 1) setImmediate(() => { nextTurn = true; });
        return writes === 2 && !nextTurn;
      },
      async get() { return undefined; },
    }, LIM, clock(T0), "n");
    const r = { runId: "r", callId: "c", amount: 10, month: "2026-12", day: "2026-12-10" };
    if (operation === "reserve") {
      expect(await g.reserve("r", "c", 10)).toEqual({ ok: true, reservation: r });
    } else {
      expect(await g.settle(r, 15)).toEqual({ outcome: "settled", overrun: 5 });
    }
    expect(writes).toBe(2);
  });

  it("reads the call and all original UTC counters in order on each of four unexplained writes", async () => {
    const events: string[] = [];
    let ticks = 0;
    const g = new BudgetGuard({
      async transact() {
        events.push("write");
        if (events.length === 1) throw new Error("transport");
        return false;
      },
      async get(key) {
        events.push(`${key.pk}/${key.sk}`);
        return undefined;
      },
    }, LIM, () => ticks++ === 0 ? T0 : new Date("2027-01-01T00:00:00Z"), "n");
    expect(await g.reserve("r", "c", 10)).toEqual({ ok: false, reason: "contention" });
    const attempt = ["write", "budget#run#r/call#c", "budget#run#r/total", "budget#day#2026-12-10/total", "budget#month#2026-12/total"];
    expect(events).toEqual([...attempt, ...attempt, ...attempt, ...attempt]);
    expect(ticks).toBe(5);
  });

  it("fails closed on a counter outage even after a matching nonce; public reads reject with the original error", async () => {
    const outage = new Error("counter unavailable");
    let writes = 0;
    const g = new BudgetGuard({
      async transact() { writes++; return false; },
      async get(key) {
        if (key.sk === "call#c") return { state: "reserved", nonce: "n", amount: 10 };
        throw outage;
      },
    }, LIM, clock(T0), "n");
    expect(await g.reserve("r", "c", 10)).toEqual({ ok: false, reason: "ledger-unavailable" });
    expect(writes).toBe(1);
    await expect(g.read("r")).rejects.toBe(outage);
  });

  it("retries unconfirmed settlement through the fourth read, but propagates synchronous read errors", async () => {
    const r = { runId: "r", callId: "c", amount: 10, month: "2026-12", day: "2026-12-10" };
    const outage = new Error("unavailable");
    let writes = 0;
    let reads = 0;
    const g = new BudgetGuard({
      async transact() { writes++; throw outage; },
      get() {
        reads++;
        if (reads > 4) throw outage;
        return reads % 2 ? Promise.reject(outage) : Promise.resolve({ state: "reserved" });
      },
    }, LIM, clock(T0), "n");
    expect(await g.settle(r, 15)).toEqual({ outcome: "failed", overrun: 5 });
    expect([writes, reads]).toEqual([4, 4]);
    await expect(g.settle(r, 15)).rejects.toBe(outage);
    expect([writes, reads]).toEqual([5, 5]);
  });

  it("a retried run (new invocation, same run and call ID) is refused as a duplicate", async () => {
    const s = new MemoryLedgerStore();
    expect((await new BudgetGuard(s, LIM, clock(T0), "first").reserve("run-a", "c1", 50_000)).ok).toBe(true);
    expect(await new BudgetGuard(s, LIM, clock(T0), "retry").reserve("run-a", "c1", 50_000)).toEqual({ ok: false, reason: "duplicate-call" });
    expect(await committed(s, ledgerKeys.month("2026-12"))).toBe(50_000);
  });

  it("settle is idempotent, including after a lost response", async () => {
    const s = new MemoryLedgerStore();
    const g = new BudgetGuard(s, LIM, clock(T0), "n1");
    const r = await g.reserve("run-a", "c1", 50_000);
    if (!r.ok) throw new Error("reserve");
    s.loseResponses = 1;
    expect((await g.settle(r.reservation, 20_000)).outcome).toBe("already-settled"); // applied, response lost, then seen as settled
    expect(s.transactCalls).toBe(2);
    expect((await g.settle(r.reservation, 20_000)).outcome).toBe("already-settled");
    expect(await committed(s, ledgerKeys.month("2026-12"))).toBe(20_000);
  });

  it("month rollover: a December reservation settles against December; January starts fresh", async () => {
    const s = new MemoryLedgerStore();
    let now = new Date("2026-12-31T23:59:59.900Z");
    const g = new BudgetGuard(s, { monthlyCap: 100_000, dailyAllowance: 100_000, runCeiling: 100_000 }, () => now, "n1");
    const r = await g.reserve("run-dec", "c1", 100_000);
    if (!r.ok) throw new Error("reserve");
    expect(await g.reserve("run-dec2", "c1", 1)).toEqual({ ok: false, reason: "daily-allowance" });
    now = new Date("2027-01-01T00:00:00.100Z");
    await g.settle(r.reservation, 60_000);
    expect(await committed(s, ledgerKeys.month("2026-12"))).toBe(60_000);
    expect(await committed(s, ledgerKeys.day("2026-12-31"))).toBe(60_000);
    expect(await committed(s, ledgerKeys.month("2027-01"))).toBe(0);
    expect((await g.reserve("run-jan", "c1", 100_000)).ok).toBe(true);
  });
});

describe("ModelGateway: reserve before the call, settle after", () => {
  const req: ModelRequest = { system: "s".repeat(1000), user: "u".repeat(3000), maxTokens: 1024 };
  const price = PRICES["bedrock:us.anthropic.claude-opus-5-5"]!;

  it("worst case = (bytes + overhead) × dearest input price + max_tokens × output price", () => {
    expect(worstCaseMicros(req, price, 512)).toBe(Math.ceil((4000 + 512) * 6.25 + 1024 * 25));
    expect(actualMicros({ inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 }, price)).toBe(5000 + 2500);
  });

  it("never calls the provider once the budget is exhausted", async () => {
    const s = new MemoryLedgerStore();
    const lim = budgetLimits(ORCHESTRATOR_POLICY.budget);
    // Month already spent up to $999.99.
    await s.transact([{ op: "add", key: ledgerKeys.month("2026-12"), field: "committed", delta: lim.monthlyCap - usdToMicros(0.01) }]);
    const p = new FakeProvider();
    const gw = new ModelGateway(new BudgetGuard(s, lim, clock(T0), "n"), "run-a", PRICES, 512, shares);
    const out = await gw.call(p, "intake-triage", "reader", req);
    expect(out).toMatchObject({ ok: false, reason: "monthly-cap" });
    expect(p.calls).toBe(0);
  });

  it("never calls the provider when the sub-pass share or the run ceiling is used up", async () => {
    const s = new MemoryLedgerStore();
    const lim = budgetLimits(ORCHESTRATOR_POLICY.budget);
    const p = new FakeProvider(() => ({ text: "{}", usage: { inputTokens: 4000, outputTokens: 1024, cacheReadTokens: 0, cacheWriteTokens: 0 }, stopReason: "end_turn" }));
    const gw = new ModelGateway(new BudgetGuard(s, lim, clock(T0), "n"), "run-a", PRICES, 512, shares);
    let ok = 0;
    for (let i = 0; i < 20; i++) if ((await gw.call(p, "task-refiner", "planner", req)).ok) ok++;
    expect(p.calls).toBe(ok);
    expect(gw.calls.at(-1)?.outcome).toBe("refused:sub-pass-budget");
    expect(await committed(s, ledgerKeys.run("run-a"))).toBeLessThanOrEqual(lim.runCeiling);
  });

  it("refuses unpriced models (fail closed)", async () => {
    const p = new FakeProvider();
    const gw = new ModelGateway(new BudgetGuard(new MemoryLedgerStore(), LIM, clock(T0), "n"), "run-a", {}, 512, shares);
    expect(await gw.call(p, "intake-triage", "reader", req)).toMatchObject({ ok: false, reason: "no-price" });
    expect(p.calls).toBe(0);
  });

  it("settles the actual cost; a provider error keeps the worst case booked", async () => {
    const s = new MemoryLedgerStore();
    const lim = budgetLimits(ORCHESTRATOR_POLICY.budget);
    const gw = new ModelGateway(new BudgetGuard(s, lim, clock(T0), "n"), "run-a", PRICES, 512, shares);
    const ok = await gw.call(new FakeProvider(), "intake-triage", "reader", req);
    expect(ok).toMatchObject({ ok: true, actual: 100 * 5 + 10 * 25 });
    const failed = await gw.call(new FakeProvider(() => new Error("throttled")), "intake-triage", "planner", req);
    expect(failed).toMatchObject({ ok: false, reason: "provider-error" });
    expect(await committed(s, ledgerKeys.run("run-a"))).toBe(750 + worstCaseMicros(req, price, 512));
  });

  it("a provider rejection before inference (4xx) books zero and releases the reservation", async () => {
    const s = new MemoryLedgerStore();
    const gw = new ModelGateway(new BudgetGuard(s, budgetLimits(ORCHESTRATOR_POLICY.budget), clock(T0), "n"), "run-a", PRICES, 512, shares);
    const rejected = Object.assign(new Error("The model returned the following errors: `temperature` is deprecated for this model."), { name: "ValidationException", $fault: "client", $metadata: { httpStatusCode: 400 } });
    const r = await gw.call(new FakeProvider(() => rejected), "intake-triage", "reader", req);
    expect(r).toMatchObject({ ok: false, reason: "provider-error", actual: 0 });
    expect(await committed(s, ledgerKeys.run("run-a"))).toBe(0);
    expect(gw.calls.at(-1)).toMatchObject({ actual_micros: 0, outcome: "provider-error:rejected" });
    // A server fault is unknown: still booked at the worst case.
    const fault = Object.assign(new Error("internal"), { $fault: "server", $metadata: { httpStatusCode: 500 } });
    await gw.call(new FakeProvider(() => fault), "intake-triage", "reader", req);
    expect(await committed(s, ledgerKeys.run("run-a"))).toBe(worstCaseMicros(req, price, 512));
  });

  it("a failed settlement keeps the worst case in the sub-pass budget and warns", async () => {
    class SettleOutage extends MemoryLedgerStore {
      override async transact(ops: Parameters<MemoryLedgerStore["transact"]>[0]): Promise<boolean> {
        if (ops.some((o) => o.op === "transition")) throw new Error("ledger down");
        return super.transact(ops);
      }
    }
    const s = new SettleOutage();
    const lim = budgetLimits(ORCHESTRATOR_POLICY.budget);
    const warnings: { msg: string; fields: Record<string, unknown> }[] = [];
    const gw = new ModelGateway(new BudgetGuard(s, lim, clock(T0), "n"), "run-a", PRICES, 512, shares, (msg, fields) => warnings.push({ msg, fields }));
    const before = gw.remainingFor("intake-triage");
    const worst = worstCaseMicros(req, price, 512);
    expect(await gw.call(new FakeProvider(), "intake-triage", "reader", req)).toMatchObject({ ok: true, actual: 750 });
    expect(gw.remainingFor("intake-triage")).toBe(before - worst);
    expect(await committed(s, ledgerKeys.run("run-a"))).toBe(worst);
    expect(warnings).toEqual([{ msg: "budget.settle_failed", fields: expect.objectContaining({ run: "run-a", sub_pass: "intake-triage", reserved_micros: worst, actual_micros: 750 }) }]);
  });

  it("a response without usage settles at the reservation", async () => {
    const s = new MemoryLedgerStore();
    const gw = new ModelGateway(new BudgetGuard(s, budgetLimits(ORCHESTRATOR_POLICY.budget), clock(T0), "n"), "run-a", PRICES, 512, shares);
    await gw.call(new FakeProvider(() => ({ text: "{}", usage: null, stopReason: "end_turn" })), "intake-triage", "reader", req);
    expect(await committed(s, ledgerKeys.run("run-a"))).toBe(worstCaseMicros(req, price, 512));
  });
});

describe("DynamoDB ledger adapter", () => {
  it("maps ops to conditional TransactWriteItems", () => {
    const k = { pk: "budget#month#2026-12", sk: "total" };
    expect(toTransactItem("t", { op: "add", key: k, field: "committed", delta: 5, limit: 100 })).toEqual({
      Update: {
        TableName: "t", Key: { pk: { S: k.pk }, sk: { S: "total" } }, UpdateExpression: "ADD #f :d",
        ConditionExpression: "attribute_not_exists(#f) OR #f <= :lim",
        ExpressionAttributeNames: { "#f": "committed" }, ExpressionAttributeValues: { ":d": { N: "5" }, ":lim": { N: "95" } },
      },
    });
    expect(toTransactItem("t", { op: "add", key: k, field: "committed", delta: -5 }).Update?.ConditionExpression).toBeUndefined();
    expect(toTransactItem("t", { op: "create", key: k, item: { state: "reserved", amount: 3 } })).toEqual({
      Put: { TableName: "t", Item: { state: { S: "reserved" }, amount: { N: "3" }, pk: { S: k.pk }, sk: { S: "total" } }, ConditionExpression: "attribute_not_exists(pk)" },
    });
    const tr = toTransactItem("t", { op: "transition", key: k, field: "state", from: "reserved", set: { state: "settled", actual: 2 } });
    expect(tr.Update?.ConditionExpression).toBe("attribute_exists(pk) AND #c = :from");
    expect(tr.Update?.UpdateExpression).toBe("SET #s0 = :s0, #s1 = :s1");
    expect(toTransactItem("t", { op: "advance", key: k, field: "at_ms", value: 10, notAfter: 4 }).Update?.ConditionExpression).toBe("attribute_not_exists(#f) OR #f <= :na");
  });

  it("returns false on cancelled transactions, refuses impossible limits locally, rethrows other errors", async () => {
    const sent: TransactItem[][] = [];
    let fail: Error | null = Object.assign(new Error("cancelled"), { name: "TransactionCanceledException" });
    const client: DynamoClient = {
      transactWriteItems: async (i) => { sent.push(i.TransactItems); if (fail) throw fail; return {}; },
      getItem: async () => ({ Item: { pk: { S: "a" }, sk: { S: "b" }, committed: { N: "7" } } }),
    };
    const store = new DynamoLedgerStore(client, "t");
    const k = { pk: "a", sk: "b" };
    expect(await store.transact([{ op: "add", key: k, field: "committed", delta: 1, limit: 10 }])).toBe(false);
    expect(await store.transact([{ op: "add", key: k, field: "committed", delta: 11, limit: 10 }])).toBe(false);
    expect(sent.length).toBe(1); // the impossible one never reached DynamoDB
    fail = Object.assign(new Error("boom"), { name: "InternalServerError" });
    await expect(store.transact([{ op: "add", key: k, field: "committed", delta: 1 }])).rejects.toThrow("boom");
    fail = null;
    expect(await store.transact([{ op: "add", key: k, field: "committed", delta: 1 }])).toBe(true);
    expect(await store.get(k)).toEqual({ pk: "a", sk: "b", committed: 7 });
  });
});
