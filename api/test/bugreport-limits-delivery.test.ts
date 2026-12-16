// Backlog Dec 16 (#40985, #39946): truthful daily-cap retry_after and delivery outcomes for bug reports.
import { describe, expect, it } from "vitest";
import { BUG_LIMITS, fileBug, issueLabels, previewBug, secondsUntilUtcDayReset, type IssueFiler } from "../src/bugreport.ts";
import { all, run } from "../src/db.ts";
import { makeEnv } from "./helpers.ts";

const BUG = {
  title: "POST /api/v1/leases/claim returns 500 for review tasks", component: "leases", severity: "major",
  steps: "1. claim", expected: "201", actual: "500", frequency: "always",
};

function seedReports(env: ReturnType<typeof makeEnv>, day: string, reports: { reporter: number; from: number; to: number }) {
  for (let i = reports.from; i < reports.to; i++) {
    run(env.ctx.db, "INSERT INTO bug_reports (id, reporter, day, component, severity, title, outcome, issue_url, at) VALUES (?,?,?,?,?,?,?,?,?)",
      `BUG-seed-${reports.reporter}-${i}`, reports.reporter, day, "api", "minor", `seed ${i}`, "filed", `https://example.test/${i}`, env.ctx.now().toISOString());
  }
}

describe("bug-report daily cap retry_after resets at UTC midnight (#40985)", () => {
  it("computes whole seconds to the next UTC midnight", () => {
    expect(secondsUntilUtcDayReset(new Date("2026-12-15T00:00:00.000Z"))).toBe(86_400);
    expect(secondsUntilUtcDayReset(new Date("2026-12-15T12:00:00.000Z"))).toBe(43_200);
    expect(secondsUntilUtcDayReset(new Date("2026-12-15T23:50:30.000Z"))).toBe(570);
    expect(secondsUntilUtcDayReset(new Date("2026-12-15T23:59:59.200Z"))).toBe(1);
  });

  it("returns the time until UTC midnight for the per-person daily cap, not a fixed hour", async () => {
    const env = makeEnv();
    env.clock.t = Date.parse("2026-12-15T23:50:30.000Z");
    seedReports(env, "2026-12-15", { reporter: 501, from: 0, to: BUG_LIMITS.perPersonPerDay });
    const token = await env.signIn(501, "reporter1");
    const res = await env.req("POST", "/api/v1/reports/bug", { token, body: BUG });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("570");
    expect(await res.json()).toEqual({
      error: "rate-limited", reason: "bug-reports-per-person-per-day", retry_after: 570,
    });
  });

  it("returns the time until UTC midnight for the global daily cap, not a fixed hour", async () => {
    const env = makeEnv();
    env.clock.t = Date.parse("2026-12-15T23:59:59.200Z");
    seedReports(env, "2026-12-15", { reporter: 900, from: 0, to: BUG_LIMITS.globalPerDay });
    const create = async () => { throw new Error("must not create past the global cap"); };
    env.ctx.issueFiler = {
      hasIssuesWrite: async () => true,
      searchOpenBugs: async () => [],
      create,
      comment: async () => ({ url: "unused" }),
    };
    const token = await env.signIn(501, "reporter1");
    const res = await env.req("POST", "/api/v1/reports/bug", { token, body: BUG });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("1");
    expect(await res.json()).toEqual({
      error: "rate-limited", reason: "bug-reports-global-per-day", retry_after: 1,
    });
  });
});

describe("bug-report delivery outcomes and labels (#39946)", () => {
  it("marks definite manual fallback as not uncertain and dispatched failure as uncertain", async () => {
    const env = makeEnv();
    const searchFail: IssueFiler = {
      hasIssuesWrite: async () => true,
      searchOpenBugs: async () => { throw new Error("search 502"); },
      create: async () => { throw new Error("unreachable"); },
      comment: async () => ({ url: "unreachable" }),
    };
    const before = await fileBug(env.ctx, 501, BUG, "req_manual", searchFail);
    expect(before).toMatchObject({
      filed: false,
      reason: "issue-filer-unavailable",
      outcome_uncertain: false,
      operator_step: "nothing was written to GitHub; the reporter broker or GitHub did not answer, so file this report by hand",
    });
    expect(before.check_url).toBeUndefined();
    expect(all(env.ctx.db, "SELECT outcome FROM bug_reports WHERE id = ?", String(before.report))).toEqual([{ outcome: "manual" }]);

    const createFail: IssueFiler = {
      hasIssuesWrite: async () => true,
      searchOpenBugs: async () => [],
      create: async () => { throw new Error("gateway timeout after POST"); },
      comment: async () => ({ url: "unreachable" }),
    };
    const after = await fileBug(env.ctx, 501, { ...BUG, title: "A distinct unreported failure in another area" }, "req_uncertain", createFail);
    expect(after).toMatchObject({ filed: false, reason: "issue-filer-unavailable", outcome_uncertain: true });
    expect(String(after.check_url)).toContain("github.com/shrincsnet/shrincs.review/issues");
    expect(String(after.operator_step)).toContain(String(after.check_url));

    const audits = all<{ request_id: string; data: string }>(env.ctx.db, "SELECT request_id, data FROM audit WHERE op = 'report.bug.manual' ORDER BY seq");
    expect(audits.map((a) => ({ request_id: a.request_id, outcome_uncertain: JSON.parse(a.data).outcome_uncertain }))).toEqual([
      { request_id: "req_manual", outcome_uncertain: false },
      { request_id: "req_uncertain", outcome_uncertain: true },
    ]);
  });

  it("includes kind:platform in bug labels, preview form URLs and body notes", () => {
    const env = makeEnv();
    expect(issueLabels("leases")).toEqual(["kind:platform", "bug", "reported-via-api", "component:leases"]);
    const preview = previewBug(env.ctx, BUG);
    expect(preview.labels).toEqual(["kind:platform", "bug", "reported-via-api", "component:leases"]);
    expect(new URL(String(preview.form_url)).searchParams.get("labels")).toBe("kind:platform,bug,reported-via-api,component:leases");
    expect(String(preview.body)).toContain("labels `kind:platform`, `bug`, `reported-via-api`");
  });
});
