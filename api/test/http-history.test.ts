import { expect, it } from "vitest";
import { appendAudit } from "../src/audit.ts";
import { run } from "../src/db.ts";
import { makeEnv } from "./helpers.ts";

it("uses the first audit filters and cursor, preserving replay JSON bytes on cache hits", async () => {
  const { ctx, req, clock } = makeEnv();
  const input = {
    at: clock.now().toISOString(), actor: "test", op: "history.list", object: "it's quoted; --", request_id: "history",
    data: { z: [null, { nested: false }], a: "text" },
  };
  const before = appendAudit(ctx.db, input);
  appendAudit(ctx.db, { ...input, op: "other" });
  appendAudit(ctx.db, { ...input, object: "other" });
  const match = appendAudit(ctx.db, input);
  const query = new URLSearchParams({ after: `${before.seq}.5`, limit: "1.9", object: input.object, op: input.op });
  const expected = JSON.stringify({ entries: [match], next_after: match.seq });
  const page = await req("GET", `/api/v1/audit?${query}&after=0&limit=2&object=other&op=other`);
  expect(page.headers.get("cache-control")).toBe("public, max-age=15");
  expect(await page.text()).toBe(expected);
  clock.advance(1000);
  const hit = await req("GET", `/api/v1/audit?${query}`);
  expect(hit.headers.get("cache-control")).toBe("public, max-age=14");
  expect(await hit.text()).toBe(expected);
});

it("reports the last intact hash and first bad sequence even with a page cursor", async () => {
  const { ctx, req, clock } = makeEnv();
  const head = appendAudit(ctx.db, {
    at: clock.now().toISOString(), actor: "test", op: "history.verify", object: "batch", request_id: "history",
  });
  run(ctx.db, `INSERT INTO audit (seq, at, actor, op, object, request_id, prev_hash, hash)
    SELECT seq + 1, at, actor, op, object, request_id, hash, 'invalid' FROM audit WHERE seq = ?`, head.seq);
  const response = await req("GET", `/api/v1/audit/verify?after=${head.seq + 1}`);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(JSON.stringify({ ok: false, bad_seq: head.seq + 1, head: head.hash }));
});
