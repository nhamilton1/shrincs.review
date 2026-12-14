// Rule review.implementer-context (ADR 0025): reviews acknowledge every implementer context entry on their subject.
import { describe, expect, it } from "vitest";
import { checkImplementerContext, currentContext, loadRepo, validateRecord, type ImplementerContextIndex } from "../src/index.ts";
import { resolve } from "node:path";

const FIXTURE = resolve(import.meta.dirname, "..", "..", "tests", "fixtures", "content");

describe("review.implementer-context", () => {
  const repo = loadRepo(FIXTURE);
  const rev = repo.findings.find((b) => b.reviews.length > 0)!;
  const r = rev.reviews[0]!;
  const fid = rev.finding.data.id;
  const day = String(r.data.created);

  it("no index: shape only, nothing required", () => {
    expect(checkImplementerContext(repo)).toEqual([]);
  });

  it("context created before the review must be acknowledged; later context need not be", () => {
    const index: ImplementerContextIndex = { [fid]: [{ id: "IMN-000001", at: `${day}T00:00:00.000Z`, superseded_by: null }, { id: "IMN-000002", at: "2999-01-01T00:00:00.000Z", superseded_by: null }] };
    const issues = checkImplementerContext(repo, index).filter((i) => i.path === r.path);
    expect(issues.map((i) => i.message).join("\n")).toContain("IMN-000001");
    expect(issues.map((i) => i.message).join("\n")).not.toContain("IMN-000002");
    r.data.implementer_context = [{ id: "IMN-000001", response: "disagree", note: "Checked; the restore path still reuses the counter." }];
    expect(checkImplementerContext(repo, index).filter((i) => i.path === r.path)).toEqual([]);
    // Acknowledging an ID that is not context on the subject is an error.
    r.data.implementer_context = [{ id: "IMN-000001", response: "agree", note: "ok" }, { id: "IMN-000009", response: "agree", note: "ok" }];
    expect(checkImplementerContext(repo, index).filter((i) => i.path === r.path).map((i) => i.message).join()).toContain("IMN-000009");
    delete r.data.implementer_context;
  });

  it("a superseded version is satisfied by acknowledging the current one", () => {
    const refs = [{ id: "IMN-000001", at: "2026-01-01T00:00:00Z", superseded_by: "IMN-000003" }, { id: "IMN-000003", at: "2026-01-02T00:00:00Z", superseded_by: null }];
    expect(currentContext(refs, "2026-01-01").map((x) => x.id)).toEqual(["IMN-000001"]);
    expect(currentContext(refs, "2026-01-05").map((x) => x.id)).toEqual(["IMN-000003"]);
  });

  it("a malformed implementer_context (a string) does not crash the rule; the schema reports it (issue 1181)", () => {
    const index: ImplementerContextIndex = { [fid]: [{ id: "IMN-000001", at: `${day}T00:00:00.000Z`, superseded_by: null }] };
    (r.data as unknown as Record<string, unknown>).implementer_context = "none present";
    try {
      expect(() => checkImplementerContext(repo)).not.toThrow();
      expect(checkImplementerContext(repo, index).filter((i) => i.path === r.path).map((i) => i.message).join()).toContain("IMN-000001");
      expect(validateRecord("review", r).some((i) => i.message.includes("implementer_context"))).toBe(true);
    } finally {
      delete r.data.implementer_context;
    }
  });

  it("schema: response must be agree | disagree | partly, with a note", () => {
    const data = { ...r.data, implementer_context: [{ id: "IMN-000001", response: "ignored" }] };
    const issues = validateRecord("review", { ...r, data });
    expect(issues.some((i) => i.message.includes("implementer_context"))).toBe(true);
  });
});

describe("governance: implementers roster", () => {
  const base = { maintainers: [{ id: 1, login: "m", since: "2026-01-01", reason: "r", granted_by: "o" }], badges: [], exceptions: [], conflicts: [] };
  const entry = { id: 7000001, login: "impl", scope: ["net-node"], affiliation: "Synthetic", granted_by: "m", granted_at: "2026-01-01", expires: "2027-01-01" };
  it("accepts a valid entry; rejects duplicates, bad scope, bad expiry and deciding roles", async () => {
    const { validateGovernance } = await import("../src/index.ts");
    expect(validateGovernance({ ...base, implementers: [entry] })).toEqual([]);
    const rules = (g: object) => validateGovernance({ ...base, ...g } as never).map((i) => i.rule);
    expect(rules({ implementers: [entry, entry] })).toContain("governance.implementer-duplicate");
    expect(rules({ implementers: [{ ...entry, scope: ["Bad Key"] }] })).toContain("governance.implementer-scope");
    expect(rules({ implementers: [{ ...entry, expires: "2025-01-01" }] })).toContain("governance.implementer-expiry");
    expect(rules({ implementers: [{ ...entry, id: 1 }] })).toContain("governance.implementer-deciding-role");
  });
});
