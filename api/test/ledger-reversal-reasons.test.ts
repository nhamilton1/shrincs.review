// Reversal explanations are exposed on private ledger reads and the public snapshot with existing `reverses` links.
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { myLedger, postLedger, reverseLedger } from "../src/ops.ts";
import { ledgerEntries } from "../src/snapshot.ts";
import { REAL_ROOT, makeEnv } from "./helpers.ts";

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");

describe("ledger reversal explanations", () => {
  it("annotates reversals and reconcile-adjust rows without changing balances", async () => {
    const env = makeEnv();
    const token = await env.signIn(611, "ledger-reason");
    const original = postLedger(env.ctx, { person: 611, centipoints: 40, event: "null-result-accepted", subject: "GRV-999999" }, "internal:outcome", "r1");
    const reversal = reverseLedger(env.ctx, original, "internal:outcome", "r2");
    const adjust = postLedger(env.ctx, { person: 611, centipoints: -10, event: "reconcile-adjust", subject: "GRV-999999" }, "internal:outcome", "r3", original);

    const view = myLedger(env.ctx, 611) as {
      total_centipoints: number;
      entries: Array<{ seq: number; centipoints: number; event: string; reverses: number | null; reason_code?: string; note?: string }>;
    };
    expect(view.total_centipoints).toBe(-10);
    expect(view.entries[0]).not.toHaveProperty("reason_code");
    expect(view.entries.find((e) => e.seq === reversal)).toMatchObject({
      event: "reversal",
      reverses: original,
      reason_code: "other",
      note: expect.stringContaining(`reverses seq ${original} (null-result-accepted)`),
    });
    expect(view.entries.find((e) => e.seq === reversal)?.note).toContain("Reason unknown");
    expect(view.entries.find((e) => e.seq === adjust)).toMatchObject({
      event: "reconcile-adjust",
      reverses: original,
      reason_code: "repricing",
      note: expect.stringContaining(`reverses seq ${original} (null-result-accepted)`),
    });

    const snapshotEntry = ledgerEntries(env.ctx).find((e) => e.seq === reversal);
    expect(snapshotEntry).toMatchObject({ reverses: original, reason_code: "other" });

    const response = await env.req("GET", "/api/v1/me/ledger", { token });
    expect(response.status).toBe(200);
    const body = (await response.json()) as typeof view;
    expect(body).toEqual(view);
  });

  it("keeps reversal reasons unknown even when current content shows a duplicate or refuted record", () => {
    const env = makeEnv({ root: CONTENT });
    const duplicate = postLedger(env.ctx, { person: 612, centipoints: 50, event: "finding-accepted", subject: "FND-000006" }, "internal:outcome", "r1");
    reverseLedger(env.ctx, duplicate, "internal:outcome", "r2");
    const refuted = postLedger(env.ctx, { person: 612, centipoints: 50, event: "finding-accepted", subject: "FND-000002" }, "internal:outcome", "r3");
    reverseLedger(env.ctx, refuted, "internal:outcome", "r4");
    const view = myLedger(env.ctx, 612) as { entries: Array<{ event: string; subject: string; reason_code?: string; note?: string }> };
    const reversals = view.entries.filter((e) => e.event === "reversal");
    expect(reversals.map((e) => [e.subject, e.reason_code])).toEqual([
      ["FND-000006", "other"],
      ["FND-000002", "other"],
    ]);
    expect(reversals.every((e) => e.note?.includes("Reason unknown"))).toBe(true);
  });
});
