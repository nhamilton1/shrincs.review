import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { getSqliteDiagnostics, setSqliteDiagnostics, SqliteDiagnostics } from "../src/sqlite-diagnostics.ts";
import { fakeSqliteDiagnostics } from "./sqlite-diagnostics-fake.ts";

it("uses the live clock and sink until a Db registers its own", () => {
  const db = new DatabaseSync(":memory:");
  const other = new DatabaseSync(":memory:");
  try {
    expect(getSqliteDiagnostics(db)).toBe(SqliteDiagnostics.live);
    const fake = fakeSqliteDiagnostics(db);
    expect(getSqliteDiagnostics(db)).toBe(fake);
    expect(getSqliteDiagnostics(other)).toBe(SqliteDiagnostics.live);
    const replacement = SqliteDiagnostics.make({ nowMs: () => 7 });
    setSqliteDiagnostics(db, replacement);
    expect(getSqliteDiagnostics(db).nowMs()).toBe(7);
    expect(replacement.warn).toBe(SqliteDiagnostics.live.warn);
  } finally {
    db.close();
    other.close();
  }
});
