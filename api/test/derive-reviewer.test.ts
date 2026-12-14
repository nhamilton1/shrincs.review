import { expect, it, vi } from "vitest";
import { tx } from "../src/db.ts";
import { deriveCtx, deriveCtxWithoutDesignations } from "../src/tasks.ts";
import { makeEnv } from "./helpers.ts";

it.each([
  ["standard", deriveCtx],
  ["automatic", deriveCtxWithoutDesignations],
] as const)("%s review reads one current person row per reviewer", (_, derive) => {
  const { ctx, clock } = makeEnv();
  const { db } = ctx;
  const date = "2026-12-10";
  ctx.governance.badges = [{ id: 9001, login: "reviewer", path: 1, reason: "test", granted_by: "admin", date }];
  ctx.governance.conflicts = [{ login: "OTHER", relationship: "author", source: "test", date }];
  ctx.governance.implementers = [{
    id: 9001, login: "reviewer", scope: ["bip"], affiliation: "test", granted_by: "admin", granted_at: date, expires: "2026-12-11",
  }];
  db.prepare("INSERT INTO people(id,login,created_at,tier,updated_at) VALUES (9001,'reviewer',?,'T2',?)").run(date, date);
  db.prepare("INSERT INTO implementer_accepted(person,scope,at) VALUES (9002,'[]',?)").run(date);
  const { people } = derive(ctx);
  const prepare = vi.spyOn(db, "prepare");
  try {
    expect(people(9001)).toEqual({ tier: "T2", badge: true, conflicted: true });
    expect(prepare.mock.calls.filter(([sql]) => /\bFROM people\b/i.test(sql))).toHaveLength(1);
    expect(people(9002)).toEqual({ tier: "T1", badge: false, conflicted: true });
    expect(people(9003)).toEqual({ tier: "T1", badge: false, conflicted: false });
    clock.advance(86_400_000);
    expect(people(9001).conflicted).toBe(false);
    expect(() => tx(db, () => {
      db.exec("UPDATE people SET tier='T3', login='other' WHERE id=9001");
      expect(people(9001)).toEqual({ tier: "T3", badge: true, conflicted: true });
      prepare.mockImplementationOnce(() => { throw new Error("reviewer read failed"); });
      people(9001);
    })).toThrow("reviewer read failed");
    expect(people(9001)).toEqual({ tier: "T2", badge: true, conflicted: false });
  } finally {
    prepare.mockRestore();
  }
});
