// linkedAccounts() reads every recorded violation on each settlement and derivation (migration v22). The read must use
// the partial index on violation rows, not walk every review_history row.
import { describe, expect, it } from "vitest";
import { all, openDb, run } from "../src/db.ts";

const VIOLATION_PAIRS = "SELECT DISTINCT reviewer, author FROM review_history WHERE violation = 1";

describe("review_history violation index (v22)", () => {
  it("linkedAccounts' violation read scans only the partial covering index", () => {
    const db = openDb(":memory:");
    const plan = all<{ detail: string }>(db, `EXPLAIN QUERY PLAN ${VIOLATION_PAIRS}`).map((r) => r.detail).join(" | ");
    expect(plan).toMatch(/USING COVERING INDEX review_history_violation\b/);
    expect(plan).not.toMatch(/TEMP B-TREE/);
  });

  it("returns exactly the distinct violation pairs", () => {
    const db = openDb(":memory:");
    const add = (reviewer: number, author: number, subject: string, violation: number) =>
      run(db, "INSERT INTO review_history (reviewer, author, subject, at, violation, source) VALUES (?, ?, ?, '2026-01-01T00:00:00Z', ?, 'test')", reviewer, author, subject, violation);
    add(1, 2, "FND-000001", 1);
    add(1, 2, "FND-000002", 1);
    add(1, 3, "FND-000003", 0);
    add(4, 5, "FND-000004", 0);
    add(4, 5, "FND-000005", 1);
    run(db, "UPDATE review_history SET violation = 1 WHERE subject = 'FND-000003'");
    run(db, "UPDATE review_history SET violation = 0 WHERE subject = 'FND-000005'");
    expect(all<{ reviewer: number; author: number }>(db, `${VIOLATION_PAIRS} ORDER BY reviewer, author`)).toEqual([
      { reviewer: 1, author: 2 },
      { reviewer: 1, author: 3 },
    ]);
  });
});
