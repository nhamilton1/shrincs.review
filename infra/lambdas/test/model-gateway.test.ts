import { describe, expect, it, vi } from "vitest";
import { BudgetGuard, MemoryLedgerStore } from "../orchestrator/budget.ts";
import { ModelGateway, type ModelProvider } from "../orchestrator/providers.ts";

const pass = "intake-triage";
const req = { system: "s", user: "u", maxTokens: 2 };
const prices = { "bedrock:fake": { input: 1, output: 4, cache_read: 0.5, cache_write: 3 } };
const shares = {
  "lease-steward": 0, "intake-triage": 0.5, "queue-balance": 0,
  "task-refiner": 0.5, "graph-gardener": 0, "health-reporter": 0,
};

function fixture() {
  const guard = new BudgetGuard(new MemoryLedgerStore(), { monthlyCap: 100, dailyAllowance: 100, runCeiling: 40 }, () => new Date(0), "n");
  const reserve = vi.spyOn(guard, "reserve");
  const settle = vi.spyOn(guard, "settle");
  const complete = vi.fn<ModelProvider["complete"]>().mockResolvedValue({
    text: "yes", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1 },
  });
  const provider = { name: "bedrock", model: "fake", complete } as const;
  const gateway = new ModelGateway(guard, "run", prices, 2, shares);
  return { gateway, provider, reserve, settle, complete };
}

describe("ModelGateway Promise boundary", () => {
  it("allocates IDs and checks eligibility synchronously, then charges rounded usage to one share", async () => {
    const { gateway, provider, reserve, settle, complete } = fixture();
    const first = gateway.call(provider, pass, "reader", req);
    const unpriced = gateway.call({ ...provider, model: "missing" }, pass, "planner", req);
    expect(reserve).toHaveBeenCalledExactlyOnceWith("run", "001-intake-triage-reader", 20);
    expect(complete).not.toHaveBeenCalled();
    expect(gateway.remainingFor(pass)).toBe(20);
    expect(gateway.calls).toMatchObject([{ call_id: "002-intake-triage-planner", outcome: "refused:no-price" }]);
    await unpriced;
    expect(await first).toEqual({ ok: true, text: "yes", reserved: 20, actual: 9 });
    expect(complete).toHaveBeenCalledExactlyOnceWith(req);
    expect(settle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 20 }), 9);
    expect(gateway.remainingFor(pass)).toBe(11);
    expect(gateway.remainingFor("task-refiner")).toBe(20);
    expect(gateway.totalActual).toBe(9);
    const denied = gateway.call(provider, pass, "reader", req);
    expect(gateway.calls.at(-1)).toMatchObject({ call_id: "003-intake-triage-reader", outcome: "refused:sub-pass-budget" });
    expect(await denied).toEqual({ ok: false, reason: "sub-pass-budget", reserved: 0, actual: 0 });
    expect(reserve).toHaveBeenCalledTimes(1);
  });

  it("holds the reservation during inference and records an overrun only after settlement", async () => {
    const { gateway, provider, complete, settle } = fixture();
    let duringInference;
    complete.mockImplementationOnce(async () => {
      duringInference = gateway.remainingFor(pass);
      return { text: "yes", stopReason: "end_turn", usage: { inputTokens: 21, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    });
    let duringSettlement;
    settle.mockImplementationOnce(async () => {
      duringSettlement = gateway.calls.length;
      return { outcome: "settled", overrun: 1 };
    });
    expect(await gateway.call(provider, pass, "reader", req)).toEqual({ ok: true, text: "yes", reserved: 20, actual: 21 });
    expect(duringInference).toBe(0);
    expect(duringSettlement).toBe(0);
    expect(gateway.calls).toMatchObject([{ outcome: "ok:overrun", actual_micros: 21 }]);
  });

  it("propagates a reserve failure by identity before charging or dispatching", async () => {
    const { gateway, provider, reserve, settle, complete } = fixture();
    const failure = { $fault: "client" };
    reserve.mockRejectedValueOnce(failure);
    await expect(gateway.call(provider, pass, "reader", req)).rejects.toBe(failure);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    expect(gateway.remainingFor(pass)).toBe(20);
    expect(gateway.calls).toEqual([]);
  });

  it.each([
    { scenario: "success", actual: 9 },
    { scenario: "synchronous client fault", actual: 0 },
    { scenario: "server rejection", actual: 20 },
  ])("settles once after $scenario and preserves a settlement failure", async ({ scenario, actual }) => {
    const { gateway, provider, settle, complete } = fixture();
    if (scenario === "synchronous client fault") complete.mockImplementationOnce(() => { throw Object.assign(new Error(), { $fault: "client" }); });
    if (scenario === "server rejection") complete.mockRejectedValueOnce({ $fault: "client", $metadata: { httpStatusCode: 503 } });
    const failure = { $metadata: { httpStatusCode: 400 } };
    settle.mockRejectedValueOnce(failure);
    await expect(gateway.call(provider, pass, "reader", req)).rejects.toBe(failure);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 20 }), actual);
    expect(gateway.remainingFor(pass)).toBe(0);
    expect(gateway.calls).toEqual([]);
  });
});
