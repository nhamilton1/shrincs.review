import { expect, it } from "vitest";
import { postLedger, reverseLedger } from "../src/ops.ts";
import { makeEnv } from "./helpers.ts";

it("stamps snapshot, board and authenticated ledger with the same ledger watermark", async () => {
  const env = makeEnv();
  const { ctx } = env;
  const token = await env.signIn(77, "fresh-contributor");

  const emptySnapshot = await (await env.req("GET", "/api/v1/snapshot")).json() as Record<string, unknown>;
  const emptyBoard = await (await env.req("GET", "/api/v1/board")).json() as Record<string, unknown>;
  for (const body of [emptySnapshot, emptyBoard]) {
    expect(body).toMatchObject({ generated_at: ctx.now().toISOString(), ledger_entry_count: 0, ledger_max_seq: null });
  }

  const seq = postLedger(ctx, { person: 77, centipoints: 125, event: "review-matched", subject: "REV-000001" }, "test", "req-fresh-1");
  reverseLedger(ctx, seq, "test", "req-fresh-2");
  const at = new Date(ctx.now().getTime() + 16_000).toISOString();
  env.clock.advance(16_000);

  const snapshot = await (await env.req("GET", "/api/v1/snapshot")).json() as {
    generated_at: string; ledger_entry_count: number; ledger_max_seq: number | null; ledger: { seq: number }[];
  };
  expect(snapshot).toMatchObject({ generated_at: at, ledger_entry_count: 2, ledger_max_seq: 2 });
  expect(snapshot.ledger.map((entry) => entry.seq)).toEqual([1, 2]);

  const board = await (await env.req("GET", "/api/v1/board")).json() as Record<string, unknown>;
  expect(board).toMatchObject({ generated_at: at, ledger_entry_count: 2, ledger_max_seq: 2 });

  const ledger = await (await env.req("GET", "/api/v1/me/ledger", { token })).json() as Record<string, unknown>;
  expect(ledger).toMatchObject({
    generated_at: at,
    ledger_entry_count: 2,
    ledger_max_seq: 2,
    total_centipoints: 0,
    entries: [
      { seq: 1, centipoints: 125 },
      { seq: 2, centipoints: -125, reverses: 1 },
    ],
  });
});
