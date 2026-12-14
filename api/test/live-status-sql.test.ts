import { expect, it, onTestFinished, vi } from "vitest";
import { appendAudit } from "../src/audit.ts";
import { openDb, run } from "../src/db.ts";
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

it("resolves recent audit actor logins via sql.in and preserves unknown, system, and non-safe integer actors", () => {
  const ctx = emptyAuditContext();
  const nowIso = iso(ctx.now());
  run(ctx.db, "INSERT INTO people (id, login, created_at, updated_at) VALUES (101, 'alice', ?, ?), (102, 'bob', ?, ?)",
    nowIso, nowIso, nowIso, nowIso);
  const overflowActor = `u${"9".repeat(400)}`;
  for (const actor of ["u101", "u102", "u101", "u999", "system", overflowActor]) {
    appendAudit(ctx.db, { at: nowIso, actor, op: "test.op", object: "obj", request_id: "req" });
  }
  const actors = liveStatusObject(ctx).recent_events.map((e) => e.actor);
  expect(actors).toEqual([overflowActor, "system", "u999", "alice", "bob", "alice"]);
});

it("skips the people IN lookup when recent audit events contain no numeric user actors", () => {
  const ctx = emptyAuditContext();
  appendAudit(ctx.db, { at: iso(ctx.now()), actor: "system", op: "test.op", object: "obj", request_id: "req" });
  const prepareSpy = vi.spyOn(ctx.db, "prepare");
  const status = liveStatusObject(ctx);
  expect(status.recent_events[0]?.actor).toBe("system");
  const peopleInQueries = prepareSpy.mock.calls
    .map(([sql]) => sql)
    .filter((sql) => /FROM people WHERE .*IN\s*\(/i.test(sql));
  expect(peopleInQueries).toEqual([]);
});

it("aggregates auto-review day and month spend via static column branches", () => {
  const ctx = emptyAuditContext();
  const nowIso = iso(ctx.now());
  const today = nowIso.slice(0, 10);
  const thisMonth = nowIso.slice(0, 7);
  const otherDaySameMonth = today.endsWith("01") ? `${thisMonth}-02` : `${thisMonth}-01`;
  const prevMonth = "2020-01";
  const prevMonthDay = "2020-01-15";

  run(ctx.db, `INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, reserved_micros, actual_micros, day, month, error, created_at, updated_at)
    VALUES
      ('ARJ-1', 'finding', 'FND-1', 'h1', 'dispatched', 1500000, 250000, ?, ?, NULL, ?, ?),
      ('ARJ-2', 'finding', 'FND-2', 'h2', 'done', 900000, 500000, ?, ?, NULL, ?, ?),
      ('ARJ-3', 'finding', 'FND-3', 'h3', 'done', 0, 1250000, ?, ?, NULL, ?, ?),
      ('ARJ-4', 'finding', 'FND-4', 'h4', 'done', 0, 9990000, ?, ?, NULL, ?, ?)`,
    today, thisMonth, nowIso, nowIso,
    today, thisMonth, nowIso, nowIso,
    otherDaySameMonth, thisMonth, nowIso, nowIso,
    prevMonthDay, prevMonth, nowIso, nowIso);

  const budget = liveStatusObject(ctx).throughput.budgets.auto_review;
  // Today: dispatched (1.50 + 0.25) + done (0.50, ignores reserved) = 2.25
  expect(budget.day_usd).toBe(2.25);
  // Month: today (2.25) + otherDaySameMonth (1.25) = 3.50; excludes prevMonth
  expect(budget.month_usd).toBe(3.5);
});

it("uses binary search lower bound for large ledger tables with timestamp skew", () => {
  const ctx = emptyAuditContext();
  const old = iso(new Date(ctx.now().getTime() - DAY - 1));
  ctx.db.prepare(`WITH RECURSIVE history(seq) AS (VALUES(1) UNION ALL SELECT seq+1 FROM history WHERE seq<5000)
    INSERT INTO ledger(seq, person, centipoints, event, subject, policy_version, at)
    SELECT seq, 1, CASE WHEN seq IN (4900, 5000) THEN 1500 ELSE 100 END, 'finding.accepted', 'FND-1', '1',
      CASE WHEN seq IN (4900, 5000) THEN ? ELSE ? END
    FROM history`).run(iso(ctx.now()), old);
  const w24 = liveStatusObject(ctx).throughput.windows["24h"];
  expect(w24.ledger_entries).toBe(2);
  expect(w24.points_awarded).toBe(30);
});

it("preserves all INDEXED BY query hints on migrated reads", () => {
  const ctx = emptyAuditContext();
  const seenSql: string[] = [];
  const prepare = ctx.db.prepare.bind(ctx.db);
  vi.spyOn(ctx.db, "prepare").mockImplementation((sql) => {
    seenSql.push(sql);
    return prepare(sql);
  });
  liveStatusObject(ctx);
  for (const hint of [
    "INDEXED BY audit_op_seq",
    "INDEXED BY leases_ended_at",
    "INDEXED BY deliveries_at",
    "INDEXED BY auto_review_jobs_state",
    "INDEXED BY bug_reports_day",
    "INDEXED BY question_reviews_decision",
  ]) {
    expect(seenSql.some((s) => s.includes(hint))).toBe(true);
  }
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

it("propagates the original SQLite failure on migrated people IN and spend queries", () => {
  for (const pattern of [/FROM people WHERE "id" IN/, /FROM auto_review_jobs WHERE day = \?/]) {
    const ctx = emptyAuditContext();
    appendAudit(ctx.db, { at: iso(ctx.now()), actor: "u42", op: "test.op", object: "obj", request_id: "req" });
    const prepare = ctx.db.prepare.bind(ctx.db);
    const failure = new Error(`synthetic failure for ${pattern.source}`);
    vi.spyOn(ctx.db, "prepare").mockImplementation((sql) => {
      if (pattern.test(sql)) throw failure;
      return prepare(sql);
    });
    let thrown: unknown;
    try {
      liveStatusObject(ctx);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(failure);
  }
});
