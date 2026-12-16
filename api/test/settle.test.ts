import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { all } from "../src/db.ts";
import { loadRepo, type BugCreditEntry, type DecisionFrontMatter, type GraveyardFrontMatter, type RecordFile, type RepoContent, type ReviewFrontMatter } from "@shrincs/checker";
import { ledgerEntries } from "../src/snapshot.ts";
import { importRepo } from "../src/tasks.ts";
import { AGENT, POLICY, REAL_ROOT, makeEnv } from "./helpers.ts";

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");

describe("ledger settlement from derived outcomes (REQ-901–903)", () => {
  it("posts finder and reviewer points for decided findings once, and is idempotent", () => {
    const env = makeEnv({ root: CONTENT });
    const rows = all<{ person: number; centipoints: number; event: string; subject: string }>(env.ctx.db, "SELECT person, centipoints, event, subject FROM ledger ORDER BY seq");
    const accepted = rows.filter((r) => r.subject === "FND-000001");
    const finder = accepted.filter((r) => r.event === "finding-accepted");
    expect(finder.length).toBe(2); // co-authors split the award
    // points-8: medium finding (1600) in core-protocol (1.50x) = 2400 cp
    expect(finder.reduce((a, r) => a + r.centipoints, 0)).toBe(2400);
    expect(accepted.filter((r) => r.event === "review-matched").length).toBe(3);
    const refuted = rows.filter((r) => r.subject === "FND-000002" && r.event === "finding-refuted");
    expect(refuted.length).toBe(1);
    expect(refuted[0]!.centipoints).toBeLessThan(0);
    // zero-sum on refutations: finder penalty + refuter payouts <= 0
    const sum2 = rows.filter((r) => r.subject === "FND-000002").reduce((a, r) => a + r.centipoints, 0);
    expect(sum2).toBeLessThanOrEqual(0);
    // nothing for undecided findings
    expect(rows.filter((r) => r.subject === "FND-000004")).toEqual([]);
    const again = importRepo(env.ctx, "req-2");
    expect(again.ledger_posted).toBe(0);
  });
  it("reverses points once when an outcome goes away, and re-posts once when it returns", () => {
    const env = makeEnv({ root: CONTENT });
    const full = loadRepo(CONTENT);
    const without = { ...full, findings: full.findings.filter((b) => b.finding.data.id !== "FND-000001") };
    const sum = () => all<{ s: number }>(env.ctx.db, "SELECT COALESCE(SUM(centipoints), 0) AS s FROM ledger WHERE subject = 'FND-000001'")[0]!.s;
    const count = () => all<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM ledger")[0]!.n;
    expect(sum()).toBeGreaterThan(0);
    expect(importRepo(env.ctx, "r1", "system:import", without).ledger_posted).toBeGreaterThan(0);
    expect(sum()).toBe(0);
    const n = count();
    expect(importRepo(env.ctx, "r2", "system:import", without).ledger_posted).toBe(0);
    expect(count()).toBe(n);
    const unlinked = all<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM ledger WHERE event = 'reversal' AND reverses IS NULL")[0]!.n;
    expect(unlinked).toBe(0);
    expect(importRepo(env.ctx, "r3", "system:import", full).ledger_posted).toBeGreaterThan(0);
    expect(sum()).toBeGreaterThan(0);
    expect(importRepo(env.ctx, "r4", "system:import", full).ledger_posted).toBe(0);
  });
});

describe("bug credits cut to 0 by the 7-day cap (points-11)", () => {
  it("are a reconcile-adjust, not a reversal, when an earlier credit takes the cap room", () => {
    const env = makeEnv({ root: CONTENT });
    const base = loadRepo(CONTENT);
    const R = 7101;
    const credit = (issue: number, severity: string) =>
      ({ issue, reporter: R, kind: "bug", severity, reason: "r", granted_by: "maint", granted_at: "2026-12-20" }) as BugCreditEntry;
    const at = (bug_credits: BugCreditEntry[]): RepoContent => ({ ...base, governance: { ...base.governance, bug_credits } });
    const filler = [credit(10, "critical"), credit(11, "critical"), credit(12, "critical")]; // 900 of the 1,000 cp cap
    importRepo(env.ctx, "b1", "system:import", at([...filler, credit(500, "high")]));
    const rows = () => all<{ centipoints: number; event: string; subject: string }>(env.ctx.db, "SELECT centipoints, event, subject FROM ledger WHERE person = ? ORDER BY seq", R);
    expect(rows().find((r) => r.subject === "ISSUE-500")).toMatchObject({ centipoints: 100, event: "bug-report-accepted" });
    // Same day, lower issue number: #400 now sorts first and takes the 100 cp; #500 still stands but pays 0.
    importRepo(env.ctx, "b2", "system:import", at([...filler, credit(500, "high"), credit(400, "critical")]));
    const taken = rows().filter((r) => r.centipoints < 0);
    expect(taken).toEqual([{ centipoints: -100, event: "reconcile-adjust", subject: "ISSUE-500" }]);
    expect(rows().find((r) => r.subject === "ISSUE-400")).toMatchObject({ centipoints: 100, event: "bug-report-accepted" });
  });
});

describe("settled rows record the agent declared for the work (issue 13342)", () => {
  type Row = { seq: number; person: number; event: string; subject: string; agent: string | null; reverses: number | null };
  const ledger = (env: ReturnType<typeof makeEnv>) => all<Row>(env.ctx.db, "SELECT seq, person, event, subject, agent, reverses FROM ledger ORDER BY seq");
  const model = (r: Row) => (r.agent ? (JSON.parse(r.agent) as { model?: string }).model : null);

  it("a finder's row carries the finding's agent and a reviewer's row the agent of that reviewer's review", () => {
    const env = makeEnv({ root: CONTENT });
    const full = loadRepo(CONTENT);
    const without = { ...full, findings: full.findings.filter((b) => b.finding.data.id !== "FND-000001") };
    // Startup settled from the fixture: every row of a decided finding names an agent.
    const first = ledger(env).filter((r) => r.subject === "FND-000001");
    expect(first.length).toBeGreaterThan(0);
    expect(first.every((r) => r.agent !== null)).toBe(true);
    // Take the finding away: each take-back carries the agent of the row it reverses.
    importRepo(env.ctx, "r1", "system:import", without);
    const after = ledger(env);
    const takeBacks = after.filter((r) => r.subject === "FND-000001" && r.reverses !== null);
    expect(takeBacks.length).toBe(first.length);
    for (const t of takeBacks) expect(t.agent).toBe(after.find((r) => r.seq === t.reverses)!.agent);
    // Bring it back after a refresh changes the agent on the finding and on each review; a re-post reuses the first
    // earlier row's agent for the same key, not the refreshed record's (issue 47281).
    const originalModel = new Map(first.map((r) => [`${r.person}|${r.event}|${r.subject}`, model(r)]));
    const again = structuredClone(full);
    const bundle = again.findings.find((b) => b.finding.data.id === "FND-000001")!;
    (bundle.finding.data.agent as { model: string }).model = "finder-model";
    for (const r of bundle.reviews) (r.data.agent as { model: string }).model = `review-model-${r.data.authors![0]}`;
    importRepo(env.ctx, "r2", "system:import", again);
    const posted = ledger(env).filter((r) => r.subject === "FND-000001" && r.seq > after.at(-1)!.seq);
    const finder = posted.filter((r) => r.event === "finding-accepted");
    expect(finder.length).toBe(2);
    // The finding's first agent goes to its authors; a co-author's row carries it too.
    expect(finder.map(model)).toEqual(finder.map((r) => originalModel.get(`${r.person}|${r.event}|${r.subject}`)));
    const reviewers = posted.filter((r) => r.event === "review-matched");
    expect(reviewers.length).toBe(3);
    for (const r of reviewers) expect(model(r)).toBe(originalModel.get(`${r.person}|${r.event}|${r.subject}`));
    // The public ledger shows the original agent.
    expect(JSON.stringify(ledgerEntries(env.ctx).find((e) => e.seq === finder[0]!.seq)?.agent)).toContain("fixture-model-a");
  });
});

describe("null-result graveyard settlement (#3980)", () => {
  const base = loadRepo(CONTENT);
  const grv = (id: string, authors: number[], extra: Record<string, unknown> = {}): RecordFile<GraveyardFrontMatter> => ({
    path: `graveyard/${id}.md`,
    body: "",
    data: {
      id, type: "graveyard", title: id, summary: "s", authors, agent: AGENT, created: "2026-12-05", updated: "2026-12-05",
      license: "MIT", kind: "null-result", subject: "TASK-000001", reason_code: "other", what_was_tried: "x", where_it_broke: "y",
      ...extra,
    } as unknown as GraveyardFrontMatter,
  });
  const rev = (id: string, subject: string, reviewer: number, verdict: "valid" | "invalid"): RecordFile<ReviewFrontMatter> => ({
    path: `reviews/${id}.md`,
    body: "",
    data: {
      id, type: "review", title: id, summary: "s", authors: [reviewer], agent: AGENT, created: "2026-12-06", updated: "2026-12-06",
      license: "MIT", subject, subject_blob_sha: "a".repeat(40), review_round: 1, lease: "LSE-000001", verdict,
      reproduction: "not-applicable", reviewer_confidence: 0.9,
    } as unknown as ReviewFrontMatter,
  });
  const dec = (id: string, subject: string, outcome: "rejected" | "redacted"): RecordFile<DecisionFrontMatter> => ({
    path: `decisions/${id}.md`,
    body: "",
    data: {
      id, type: "decision", title: id, summary: "s", authors: [9000001], agent: AGENT, created: "2026-12-07", updated: "2026-12-07",
      license: "MIT", subject, kind: outcome === "redacted" ? "redaction" : "contested-adjudication", outcome, reason: "r",
    } as unknown as DecisionFrontMatter,
  });
  const withExtra = (extra: { graveyard?: RecordFile<GraveyardFrontMatter>[]; reviews?: RecordFile<ReviewFrontMatter>[]; decisions?: RecordFile<DecisionFrontMatter>[] }): RepoContent => ({
    ...base,
    graveyard: [...base.graveyard, ...(extra.graveyard ?? [])],
    reviews: [...base.reviews, ...(extra.reviews ?? [])],
    decisions: [...base.decisions, ...(extra.decisions ?? [])],
  });
  const rowsFor = (env: ReturnType<typeof makeEnv>, subject: string) =>
    all<{ seq: number; person: number; centipoints: number; event: string; reverses: number | null }>(
      env.ctx.db, "SELECT seq, person, centipoints, event, reverses FROM ledger WHERE subject = ? ORDER BY seq", subject,
    );

  it("auto-accepts and pays merged null-result graveyard records with 0 reviews when null_result_object_reviews_required is 0", () => {
    const env = makeEnv({ root: CONTENT });
    const g = grv("GRV-000801", [7001]);
    const repo = withExtra({ graveyard: [g] });
    expect(importRepo(env.ctx, "r1", "system:import", repo).ledger_posted).toBe(1);
    expect(rowsFor(env, "GRV-000801").map((r) => [r.person, r.centipoints, r.event])).toEqual([[7001, 60, "null-result-accepted"]]);
    expect(importRepo(env.ctx, "r2", "system:import", repo).ledger_posted).toBe(0);
  });

  it("does not auto-accept null-result graveyard records when null_result_object_reviews_required is 2", () => {
    const pol = structuredClone(POLICY);
    pol.quorum.deliverables.null_result_object_reviews_required = 2;
    const env = makeEnv({ root: CONTENT, policy: pol });
    const g = grv("GRV-000802", [7001]);
    expect(importRepo(env.ctx, "r1", "system:import", withExtra({ graveyard: [g] })).ledger_posted).toBe(0);
    expect(rowsFor(env, "GRV-000802")).toEqual([]);
    const accepted = withExtra({ graveyard: [g], reviews: [rev("REV-900801", "GRV-000802", 7101, "valid"), rev("REV-900802", "GRV-000802", 7102, "valid")] });
    importRepo(env.ctx, "r2", "system:import", accepted);
    expect(rowsFor(env, "GRV-000802").filter((r) => r.event === "null-result-accepted").map((r) => [r.person, r.centipoints])).toEqual([[7001, 60]]);
  });

  it("reverses null_result_accepted when disputed, penalizes quorum-rejected wrong claims, and bonus-boosts fact-checkers", () => {
    const env = makeEnv({ root: CONTENT });
    const g = grv("GRV-000803", [7001]);
    const gDec = grv("GRV-000804", [7002]);
    importRepo(env.ctx, "r1", "system:import", withExtra({ graveyard: [g, gDec] }));
    expect(rowsFor(env, "GRV-000803").map((r) => [r.person, r.centipoints, r.event])).toEqual([[7001, 60, "null-result-accepted"]]);
    expect(rowsFor(env, "GRV-000804").map((r) => [r.person, r.centipoints, r.event])).toEqual([[7002, 60, "null-result-accepted"]]);
    // Disputed by 1 invalid review -> draft -> reversal to 0 (not penalized by a single review);
    // decision rejects GRV-000804 -> reversal (-60) AND object-rejected accuracy penalty (-150)!
    const r1 = rev("REV-900803", "GRV-000803", 7101, "invalid");
    importRepo(env.ctx, "r2", "system:import", withExtra({ graveyard: [g, gDec], reviews: [r1], decisions: [dec("DEC-900804", "GRV-000804", "rejected")] }));
    const disputedRows = rowsFor(env, "GRV-000803");
    expect(disputedRows.map((r) => [r.person, r.centipoints, r.event])).toEqual([[7001, 60, "null-result-accepted"], [7001, -60, "reversal"]]);
    expect(disputedRows[1]!.reverses).toBe(disputedRows[0]!.seq);
    expect(rowsFor(env, "GRV-000804").map((r) => [r.person, r.centipoints, r.event])).toEqual([
      [7002, 60, "null-result-accepted"],
      [7002, -60, "reversal"],
      [7002, -450, "object-rejected"],
    ]);
    // Second invalid review rejects GRV-000803, penalizes author 7001 (-150), penalizes any rubber-stamp valid reviewer (-75),
    // and pays both matching fact-checkers the 1.50x Core refutation bounty (150 * 1.5 = 225 cp each)!
    const r2 = rev("REV-900804", "GRV-000803", 7102, "invalid");
    const rRubber = rev("REV-900805", "GRV-000803", 7103, "valid");
    importRepo(env.ctx, "r3", "system:import", withExtra({ graveyard: [g, gDec], reviews: [r1, r2, rRubber], decisions: [dec("DEC-900804", "GRV-000804", "rejected")] }));
    expect(rowsFor(env, "GRV-000803").filter((r) => r.event === "object-rejected").map((r) => [r.person, r.centipoints])).toEqual([[7001, -450]]);
    expect(rowsFor(env, "GRV-000803").filter((r) => r.event === "object-review-mismatched").map((r) => [r.person, r.centipoints])).toEqual([[7103, -75]]);
    expect(rowsFor(env, "GRV-000803").filter((r) => r.event === "object-review-matched").map((r) => [r.person, r.centipoints])).toEqual([[7101, 225], [7102, 225]]);
  });
});
