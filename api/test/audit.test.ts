import { Effect } from "effect";
import { expect, it } from "vitest";
import { appendAudit, listAudit, readAuditPage } from "../src/audit.ts";
import { openDb } from "../src/db.ts";
import { sqliteReadLayer } from "../src/sqlite-reads.ts";

it("sanitizes non-finite and fractional pagination inputs directly inside readAuditPage and listAudit", () => {
  const db = openDb();
  try {
    for (let i = 1; i <= 3; i++) {
      appendAudit(db, {
        at: `2026-12-13T00:00:0${i}Z`,
        actor: "u1",
        op: "test.op",
        object: `OBJ-${i}`,
        request_id: `req_${i}`,
      });
    }

    const runPage = (q: Parameters<typeof readAuditPage>[0]) =>
      Effect.runSync(readAuditPage(q).pipe(Effect.provide(sqliteReadLayer(db))));

    for (const badAfter of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5]) {
      const page = runPage({ after: badAfter });
      expect(page.entries.map((e) => e.seq)).toEqual([1, 2, 3]);
      expect(page.next_after).toBeNull();
      expect(listAudit(db, { after: badAfter }).map((e) => e.seq)).toEqual([1, 2, 3]);
    }

    expect(runPage({ after: 1.5 }).entries.map((e) => e.seq)).toEqual([2, 3]);
    expect(listAudit(db, { after: 1.5 }).map((e) => e.seq)).toEqual([2, 3]);

    for (const badLimit of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 5000]) {
      expect(runPage({ limit: badLimit }).entries.map((e) => e.seq)).toEqual([1, 2, 3]);
    }

    const one = runPage({ limit: 1.5 });
    expect(one.entries.map((e) => e.seq)).toEqual([1]);
    expect(one.next_after).toBe(1);

    expect(runPage({ limit: 0 }).entries.map((e) => e.seq)).toEqual([1]);
    expect(runPage({ limit: -10 }).entries.map((e) => e.seq)).toEqual([1]);
  } finally {
    db.close();
  }
});
