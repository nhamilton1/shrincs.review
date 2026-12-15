// A take-back the reconcile makes because only an amount changed is a `reconcile-adjust`, not a `reversal`, and it
// never counts for tiers (ADR 4004 amendment of 2026-12-12). A `reversal` is a decided outcome that no longer stands.
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRepo, type CommonFrontMatter, type PointsPolicy, type RecordFile, type RepoContent } from "@shrincs/checker";
import { clearDesignation } from "../src/autoreview.ts";
import { makeCtx, type Ctx } from "../src/context.ts";
import { all, run } from "../src/db.ts";
import { postLedger } from "../src/ops.ts";
import { projectInputs, refreshTier } from "../src/people.ts";
import { settleLedger } from "../src/settle.ts";
import { importRepo } from "../src/tasks.ts";
import { AGENT, POLICY, REAL_ROOT, makeEnv, type TestEnv } from "./helpers.ts";

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");
const withCap = (cap: number) => ({
  ...POLICY,
  points: {
    ...POLICY.points,
    graph_node: 50,
    graph_link: 20,
    graph_daily_cap: cap,
    mission_multipliers: undefined,
    breadth_bonus: undefined,
  },
}) as typeof POLICY;
const A = 7001;

type Row = { seq: number; person: number; centipoints: number; event: string; subject: string; reverses: number | null };
const rows = (ctx: Ctx) => all<Row>(ctx.db, "SELECT seq, person, centipoints, event, subject, reverses FROM ledger ORDER BY seq").filter((r) => !r.subject.startsWith("FND-"));
const total = (ctx: Ctx) => rows(ctx).filter((r) => r.person === A).reduce((s, r) => s + r.centipoints, 0);
const reversalFlag = (env: TestEnv) => projectInputs(env.ctx, A, env.clock.now()).reversal_last_30d;

const con = (slug: string, links = 5): RecordFile<CommonFrontMatter> => ({
  path: `graph/concepts/CON-${slug}.md`, body: "",
  data: { id: `CON-${slug}`, type: "concept", title: slug, summary: "s", authors: [A], agent: AGENT, created: "2026-12-01", updated: "2026-12-01", license: "MIT",
    links: Array.from({ length: links }, (_, i) => ({ type: "cites", target: `CON-t${i}` })) } as unknown as CommonFrontMatter,
});
const designate = (ctx: Ctx, object: string, at: string) =>
  run(ctx.db, `INSERT OR REPLACE INTO designations (object, kind, job, content_hash, verdict, severity, confidence, duplicate_of, citations, reasoning, model, cost_micros, effect, confirmed_by, confirmed_at, at, proof_related)
    VALUES (?, 'object', 'ARJ-x', 'h', 'valid', NULL, 0.9, NULL, '[]', 'r', 'm', 0, 'decides', NULL, NULL, ?, 0)`, object, at);

const base = loadRepo(CONTENT);
/** 8 nodes of 150 cp each for A, all accepted on one UTC day. */
const nodes = Array.from({ length: 8 }, (_, i) => con(`e${i}`));
const repo: RepoContent = { ...base, nodes: [...base.nodes, ...nodes] };
/** The same database read with another points policy, as after a policy merge (content sync). */
const withPolicy = (env: TestEnv, policy: typeof POLICY): Ctx =>
  makeCtx({ db: env.ctx.db, clock: env.clock, github: env.gh, repoRoot: CONTENT, config: env.ctx.config, secrets: env.ctx.secrets, policy, random: () => 0 });

function settledAt(cap: number): TestEnv {
  const env = makeEnv({ root: CONTENT, policy: withCap(cap) });
  nodes.forEach((n, i) => designate(env.ctx, n.data.id, `2026-12-08T10:0${i}:00.000Z`));
  importRepo(env.ctx, "r1", "system:import", repo);
  return env;
}

describe("reconcile adjustments are not reversals (ADR 4004 amendment, 2026-12-12)", () => {
  it("a raised daily cap (ADR 0037) re-posts with reconcile-adjust; no reversal, no tier effect, same totals", () => {
    const env = settledAt(1000);
    // 6 full, 100 of the 7th, nothing for the 8th.
    expect(total(env.ctx)).toBe(1000);
    expect(reversalFlag(env)).toBe(false);
    const raised = withPolicy(env, withCap(5000));
    expect(settleLedger(raised, repo, "r2")).toBe(3);
    const r = rows(env.ctx);
    expect(r.slice(-3).map((x) => [x.event, x.subject, x.centipoints])).toEqual([
      ["reconcile-adjust", "CON-e6", -100], ["graph-accepted", "CON-e6", 150], ["graph-accepted", "CON-e7", 150],
    ]);
    expect(r.find((x) => x.event === "reconcile-adjust")!.reverses).toBe(r.find((x) => x.subject === "CON-e6")!.seq);
    expect(r.some((x) => x.event === "reversal")).toBe(false);
    expect(total(env.ctx)).toBe(8 * 150);
    expect(reversalFlag(env)).toBe(false);
    expect(settleLedger(raised, repo, "r3")).toBe(0);
  });

  it("a lowered cap that pays a still-accepted node 0 is an adjustment too", () => {
    const env = settledAt(1000);
    const lowered = withPolicy(env, withCap(500));
    settleLedger(lowered, repo, "r2");
    const taken = rows(env.ctx).filter((x) => x.centipoints < 0);
    // CON-e3 drops to 50 (re-posted), CON-e4..e6 to 0 (not re-posted): all four are adjustments.
    expect(taken.map((x) => [x.event, x.subject])).toEqual([
      ["reconcile-adjust", "CON-e3"], ["reconcile-adjust", "CON-e4"], ["reconcile-adjust", "CON-e5"], ["reconcile-adjust", "CON-e6"],
    ]);
    expect(total(env.ctx)).toBe(500);
    expect(reversalFlag(env)).toBe(false);
    expect(settleLedger(lowered, repo, "r3")).toBe(0);
  });

  it("an outcome that no longer stands is still a reversal and still counts", () => {
    const env = settledAt(1000);
    clearDesignation(env.ctx, "CON-e0", "operator:test", "wrong", "r2");
    const r = rows(env.ctx);
    // The cap room CON-e0 freed moves to CON-e6 and CON-e7: that part is an adjustment, the withdrawn node a reversal.
    expect(r.filter((x) => x.centipoints < 0).map((x) => [x.event, x.subject, x.centipoints])).toEqual([["reversal", "CON-e0", -150], ["reconcile-adjust", "CON-e6", -100]]);
    expect(reversalFlag(env)).toBe(true);
  });

  it("an older reversal whose credit was posted again later does not count; one whose credit is gone does", () => {
    const env = makeEnv({ root: CONTENT, policy: withCap(1000) });
    const a = postLedger(env.ctx, { person: A, centipoints: 1, event: "graph-accepted", subject: "CON-l" }, "system:settle", "t");
    postLedger(env.ctx, { person: A, centipoints: -1, event: "reversal", subject: "CON-l" }, "system:settle", "t", a);
    postLedger(env.ctx, { person: A, centipoints: 55, event: "graph-accepted", subject: "CON-l" }, "system:settle", "t");
    expect(reversalFlag(env)).toBe(false);
    const b = postLedger(env.ctx, { person: A, centipoints: 110, event: "graph-accepted", subject: "CON-m" }, "system:settle", "t");
    postLedger(env.ctx, { person: A, centipoints: -110, event: "reversal", subject: "CON-m" }, "system:settle", "t", b);
    expect(reversalFlag(env)).toBe(true);
    postLedger(env.ctx, { person: A, centipoints: 110, event: "graph-accepted", subject: "CON-m" }, "system:settle", "t");
    expect(reversalFlag(env)).toBe(false);
  });

  it("a reconcile-adjust (including to 0 under a daily cap) does not resurrect an earlier restored reversal (issue #36323)", () => {
    const env = makeEnv({ root: CONTENT, policy: withCap(1000) });
    // Paid -> stale-boot reversal -> re-paid -> repriced via reconcile-adjust -> capped to 0 via reconcile-adjust.
    const paid1 = postLedger(env.ctx, { person: A, centipoints: 100, event: "null-result-accepted", subject: "GRV-006392" }, "system:settle", "content-sync");
    postLedger(env.ctx, { person: A, centipoints: -100, event: "reversal", subject: "GRV-006392" }, "system:settle", "startup", paid1);
    expect(reversalFlag(env)).toBe(true);
    const paid2 = postLedger(env.ctx, { person: A, centipoints: 100, event: "null-result-accepted", subject: "GRV-006392" }, "system:settle", "content-sync");
    expect(reversalFlag(env)).toBe(false);
    // Mid-reprice: reconcile-adjust posted before the replacement credit must not transiently flap reversal_last_30d.
    postLedger(env.ctx, { person: A, centipoints: -100, event: "reconcile-adjust", subject: "GRV-006392" }, "system:settle", "content-sync", paid2);
    expect(reversalFlag(env)).toBe(false);
    const paid3 = postLedger(env.ctx, { person: A, centipoints: 40, event: "null-result-accepted", subject: "GRV-006392" }, "system:settle", "content-sync");
    expect(reversalFlag(env)).toBe(false);
    // Capped to 0 cp via reconcile-adjust with no replacement positive row: outcome still stands, no zombie reversal.
    postLedger(env.ctx, { person: A, centipoints: -40, event: "reconcile-adjust", subject: "GRV-006392" }, "system:settle", "startup", paid3);
    expect(reversalFlag(env)).toBe(false);
  });

  it("a real reversal after a restored and adjusted credit still sets reversal_last_30d", () => {
    const env = makeEnv({ root: CONTENT, policy: withCap(1000) });
    const paid1 = postLedger(env.ctx, { person: A, centipoints: 100, event: "graph-accepted", subject: "CON-z" }, "system:settle", "t");
    postLedger(env.ctx, { person: A, centipoints: -100, event: "reversal", subject: "CON-z" }, "system:settle", "t", paid1);
    const paid2 = postLedger(env.ctx, { person: A, centipoints: 100, event: "graph-accepted", subject: "CON-z" }, "system:settle", "t");
    postLedger(env.ctx, { person: A, centipoints: -100, event: "reconcile-adjust", subject: "CON-z" }, "system:settle", "t", paid2);
    const paid3 = postLedger(env.ctx, { person: A, centipoints: 40, event: "graph-accepted", subject: "CON-z" }, "system:settle", "t");
    expect(reversalFlag(env)).toBe(false);
    // Later genuine reversal of the adjusted credit must still count.
    postLedger(env.ctx, { person: A, centipoints: -40, event: "reversal", subject: "CON-z" }, "system:settle", "t", paid3);
    expect(reversalFlag(env)).toBe(true);
  });

  it("a positive reversal refunding an overturned penalty does not set reversal_last_30d or demote T2 -> T1 (#37226)", async () => {
    const env = makeEnv({ root: CONTENT, policy: withCap(1000) });
    await env.signIn(A, "alice", { ageDays: 400 });
    // Earn T2 via two accepted outputs so reversing one still leaves accepted_outputs >= 1.
    postLedger(env.ctx, { person: A, centipoints: 150, event: "graph-accepted", subject: "CON-keep" }, "system:settle", "t");
    const credit = postLedger(env.ctx, { person: A, centipoints: 150, event: "graph-accepted", subject: "CON-ok" }, "system:settle", "t");
    expect(refreshTier(env.ctx, A).tier).toBe("T2");
    expect(reversalFlag(env)).toBe(false);

    // Penalty posted (e.g. review-mismatched -75) and later overturned via a positive reversal (+75).
    const penalty = postLedger(env.ctx, { person: A, centipoints: -75, event: "review-mismatched", subject: "REV-1" }, "system:settle", "t");
    postLedger(env.ctx, { person: A, centipoints: 75, event: "reversal", subject: "REV-1" }, "system:settle", "t", penalty);
    expect(reversalFlag(env)).toBe(false);
    expect(refreshTier(env.ctx, A).tier).toBe("T2");

    // Reversing a positive accepted credit still sets reversal_last_30d and demotes T2 -> T1 even with CON-keep intact.
    postLedger(env.ctx, { person: A, centipoints: -150, event: "reversal", subject: "CON-ok" }, "system:settle", "t", credit);
    expect(reversalFlag(env)).toBe(true);
    expect(refreshTier(env.ctx, A).tier).toBe("T1");
  });
});
