import { expect, it, onTestFinished, vi } from "vitest";
import { appendAudit } from "../src/audit.ts";
import { openDb } from "../src/db.ts";
import { liveStatusObject } from "../src/live-status.ts";
import { DAY, HOUR, MIN, iso } from "../src/util.ts";
import { makeEnv } from "./helpers.ts";

function emptyAuditContext() {
  // The app fixture appends startup events; use an empty migrated database for exact counts.
  const db = openDb();
  onTestFinished(() => db.close());
  return { ...makeEnv().ctx, db };
}

it("counts audit events inclusively at each live cutoff, including future timestamps", () => {
  const ctx = emptyAuditContext();
  const counts = () => Object.values(liveStatusObject(ctx).throughput.windows).map((w) => w.audit_events);
  expect(counts()).toEqual([0, 0, 0, 0]);
  for (const age of [DAY + 1, DAY, HOUR + 1, HOUR, 15 * MIN + 1, 15 * MIN, 5 * MIN + 1, 5 * MIN, 0, -1]) {
    appendAudit(ctx.db, {
      at: iso(new Date(ctx.now().getTime() - age)), actor: "test", op: "test", object: "sample", request_id: "test",
    });
  }
  expect(counts()).toEqual([3, 5, 7, 9]);
});

it("keeps recent events within the audit sequence lookback despite timestamp skew", () => {
  const ctx = emptyAuditContext();
  const old = iso(new Date(ctx.now().getTime() - DAY - 1));
  ctx.db.prepare(`WITH RECURSIVE history(seq) AS (VALUES(1) UNION ALL SELECT seq+1 FROM history WHERE seq<5000)
    INSERT INTO audit(seq, at, actor, op, object, request_id, prev_hash, hash)
    SELECT seq, CASE WHEN seq IN (4900, 5000) THEN ? ELSE ? END, 'test', 'test', 'sample', 'test', '', ''
    FROM history`).run(iso(ctx.now()), old);
  const status = liveStatusObject(ctx);
  expect(status.throughput.windows["24h"].audit_events).toBe(2);
  expect(status.recent_events).toHaveLength(20);
  expect(status.recent_events[0]).toMatchObject({ seq: 5000, new_state: null });
});

it("propagates the original SQLite audit window failure", () => {
  const ctx = emptyAuditContext();
  const prepare = ctx.db.prepare.bind(ctx.db);
  const failure = new Error("synthetic audit read failure");
  vi.spyOn(ctx.db, "prepare").mockImplementation((sql) => {
    if (/FROM audit WHERE seq >= \? AND at >= \?/.test(sql)) throw failure;
    return prepare(sql);
  });
  let thrown: unknown;
  try {
    liveStatusObject(ctx);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBe(failure);
});
