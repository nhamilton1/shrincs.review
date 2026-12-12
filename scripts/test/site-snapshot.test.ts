import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateSiteSnapshot } from "../ops/validate-site-snapshot.ts";

const now = Date.parse("2026-12-12T12:00:00Z");
const snapshot = {
  ...JSON.parse(readFileSync(new URL("../../tests/fixtures/api-snapshot.json", import.meta.url), "utf8")),
  generated_at: new Date(now).toISOString(),
};

describe("site publication snapshot", () => {
  it("accepts a fresh snapshot even before any points have posted", () => {
    validateSiteSnapshot(snapshot, now);
    validateSiteSnapshot({ ...snapshot, ledger: [] }, now);
  });
  it("rejects stale, future, missing and malformed timestamps", () => {
    for (const generated_at of [new Date(now - 300001).toISOString(), new Date(now + 60001).toISOString(), undefined, [snapshot.generated_at]]) {
      expect(() => validateSiteSnapshot({ ...snapshot, generated_at }, now)).toThrow(/freshness/);
    }
  });
  it("keeps the last working publication when either board loses data", () => {
    for (const broken of [{ tasks: [] }, { tasks: [{}] }, { ledger: undefined }, { ledger: [{}] }, { people: [{}] }, { status: null }]) {
      expect(() => validateSiteSnapshot({ ...snapshot, ...broken }, now)).toThrow(/Site snapshot/);
    }
  });
});
