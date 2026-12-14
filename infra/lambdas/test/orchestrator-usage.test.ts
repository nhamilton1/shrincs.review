import { expect, it, vi } from "vitest";
import { ledgerKeys, MemoryLedgerStore } from "../orchestrator/budget.ts";
import { loadConfig } from "../orchestrator/config.ts";
import { runPass, type RunReport } from "../orchestrator/handler.ts";

async function usagePass({ failRead = false, idle = false } = {}) {
  const config = loadConfig({
    ORCHESTRATOR_ENABLED: "true", BUDGET_TABLE: "test", CONTENT_REPO: "test/content", PLATFORM_REPO: "test/platform",
    TASK_API_BASE: "https://example.invalid", INTERNAL_HMAC_SECRET_ARN: "test", BROKER_FUNCTION_NAME: "test", AWS_REGION: "test",
  });
  const ledger = new MemoryLedgerStore();
  const get = ledger.get.bind(ledger);
  const month = ledgerKeys.month("2026-12");
  const read = vi.spyOn(ledger, "get").mockImplementation(async (key) => {
    if (failRead && key.pk === month.pk) throw new Error("untrusted ledger details");
    return get(key);
  });
  const log = vi.fn();
  const publishRunReport = vi.fn(async (_report: RunReport) => {});
  const result = await runPass({
    config, ledger, log, now: () => new Date("2026-12-10T13:00:05Z"), nonce: "test",
    providers: [{
      name: "bedrock", model: config.bedrockModelId,
      complete: async () => ({
        text: '{"actions":[]}', stopReason: "end_turn",
        usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    }],
    taskApi: {
      orchestratorPaused: async () => false, reassignableLeases: async () => [], intake: async () => [],
      taskStats: async () => idle ? [] : [{ task: "TASK-000001", kind: "area-review", priority: 3, open_slots: 1, releases: {} }],
      queueStats: async () => ({ review_backlog: 1, oldest_review_age_hours: 1, intake_last_24h: 0, open_findings: 0 }),
      reassign: vi.fn(), publishRunReport,
    },
    github: {
      orchestratorPrStats: async () => ({ open: 0, approved: 0, rejected_as_malfunction: 0 }),
      graphNodes: async () => [], areas: async () => [], setLabel: vi.fn(), openPr: vi.fn(),
    },
  }, { pass: "scheduled" });
  if (result.status !== "completed") throw new Error("Expected completed pass");
  expect(publishRunReport.mock.calls).toEqual([[result.report]]);
  expect(read.mock.calls).toEqual([[ledgerKeys.run(result.report.id)], [ledgerKeys.day("2026-12-10")], [month]]);
  return { report: result.report, logs: log.mock.calls, ledger };
}

it("flags a failed final ledger read on the pass summary without losing settled spend or retrying", async () => {
  const healthy = await usagePass();
  const failed = await usagePass({ failRead: true });
  const { spend_usd, budget } = healthy.report;
  expect(spend_usd).toBeGreaterThan(0);
  expect(budget).toMatchObject({ day_committed_usd: spend_usd, month_committed_usd: spend_usd });
  expect(failed.ledger.items).toEqual(healthy.ledger.items);
  expect(failed.ledger.transactCalls).toBe(3); // admission, reservation, settlement
  expect(failed.report).toEqual({
    ...healthy.report, budget: { ...budget, day_committed_usd: 0, month_committed_usd: 0 },
  });
  expect(healthy.logs).toHaveLength(1);
  expect(healthy.logs[0]![0]).not.toHaveProperty("budget_usage");
  expect(failed.logs).toStrictEqual([[{ ...healthy.logs[0]![0], budget_usage: "read_failed_reported_zero" }]]);
});

it("does not flag genuine zero commitments", async () => {
  const { report, logs } = await usagePass({ idle: true });
  expect(report.budget).toMatchObject({ day_committed_usd: 0, month_committed_usd: 0 });
  expect(logs).toHaveLength(1);
  expect(logs[0]![0]).not.toHaveProperty("budget_usage");
});
