import { vi } from "vitest";
import type { Db } from "../src/db.ts";
import { setSqliteDiagnostics, type SqliteDiagnostics } from "../src/sqlite-diagnostics.ts";

/** A SQLite diagnostics fake: a clock fixed at 0 and a silent warning sink, both vi.fn so tests can script them. */
export function fakeSqliteDiagnostics(db?: Db) {
  const fake = {
    nowMs: vi.fn<() => number>(() => 0),
    warn: vi.fn<(event: string, fields: object) => void>(),
  } satisfies SqliteDiagnostics.Interface;
  if (db !== undefined) setSqliteDiagnostics(db, fake);
  return fake;
}
