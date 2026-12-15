// Security audit round 4 (API): linked accounts leave quorum (F5), unchanged re-designations keep `at` (F1),
// designations are bound to the finding record they judged (KNOWN-1), follow-up credit needs the task's own lease (F3).
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { deriveFinding, loadRepo, type AutoReviewJob, type FindingBundle, type RepoContent } from "@shrincs/checker";
import { applyResult, backfill, dispatch, findingContentHash, replayAutoReview } from "../src/autoreview.ts";
import { all, get, run } from "../src/db.ts";
import { followUpCredit } from "../src/settle.ts";
import { deriveCtx, importRepo } from "../src/tasks.ts";
import { POLICY, REAL_ROOT, makeEnv } from "./helpers.ts";

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");
const F = "FND-000001"; // accepted in the fixture: authors 9000005, 9000007; reviews REV-000001..3 by 9000002, 9000003, 9000004

const bundle = (repo: RepoContent, id: string) => repo.findings.find((b) => b.finding.data.id === id)!;
const withFinding = (repo: RepoContent, id: string, patch: Record<string, unknown>): RepoContent =>
  ({ ...repo, findings: repo.findings.map((b) => (b.finding.data.id === id ? { ...b, finding: { ...b.finding, data: { ...b.finding.data, ...patch } } } : b)) }) as RepoContent;

describe("F5: linked accounts do not count toward quorum", () => {
  it("a flagged cluster linking a reviewer to an author removes that review from the tally", () => {
    const { ctx } = makeEnv({ root: CONTENT });
    const before = deriveFinding(bundle(ctx.repo!, F), deriveCtx(ctx));
    expect(before.reviews.find((r) => r.id === "REV-000001")).toMatchObject({ counted: true });
    const supportBefore = before.support;

    run(ctx.db, "INSERT INTO controls (scope, value, reason, by, at) VALUES ('cluster:c1', ?, 'ring', 'maint', ?)", JSON.stringify({ members: [9000002, 9000005] }), ctx.now().toISOString());
    const after = deriveFinding(bundle(ctx.repo!, F), deriveCtx(ctx));
    expect(after.reviews.find((r) => r.id === "REV-000001")).toMatchObject({ counted: false, reason: "linked-account" });
    expect(after.reviews.filter((r) => r.id !== "REV-000001").every((r) => r.counted)).toBe(true);
    expect(after.support).toBe(supportBefore - 1);
  });

  it("a review_history violation row (reviewer -> author) removes the review; the reverse direction does not", () => {
    const { ctx } = makeEnv({ root: CONTENT });
    run(ctx.db, "INSERT INTO review_history (reviewer, author, subject, at, matched, violation, source) VALUES (9000003, 9000007, 'FND-000099', '2026-12-01', NULL, 1, 'test')");
    run(ctx.db, "INSERT INTO review_history (reviewer, author, subject, at, matched, violation, source) VALUES (9000005, 9000004, 'FND-000098', '2026-12-01', NULL, 1, 'test')");
    const out = deriveFinding(bundle(ctx.repo!, F), deriveCtx(ctx));
    expect(out.reviews.find((r) => r.id === "REV-000002")).toMatchObject({ counted: false, reason: "linked-account" });
    expect(out.reviews.find((r) => r.id === "REV-000003")).toMatchObject({ counted: true });
  });

  it("a conflicts.yaml second-account entry also excludes the main account's review of the second account's finding", () => {
    const { ctx } = makeEnv({ root: CONTENT });
    run(ctx.db, "INSERT INTO people (id, login, tier, created_at, updated_at) VALUES (9000004, 'main-reviewer', 'T1', '2026-01-01', '2026-01-01') ON CONFLICT(id) DO UPDATE SET login = excluded.login");
    run(ctx.db, "INSERT INTO people (id, login, tier, created_at, updated_at) VALUES (9000007, 'alt-author', 'T1', '2026-01-01', '2026-01-01') ON CONFLICT(id) DO UPDATE SET login = excluded.login");
    ctx.governance = { ...ctx.governance, conflicts: [...(ctx.governance.conflicts ?? []), { login: "alt-author", relationship: "second account of @main-reviewer" } as never] };
    // The register itself only marks the listed (second) account; the main account is not conflicted on its own.
    const out = deriveFinding(bundle(ctx.repo!, F), deriveCtx(ctx));
    expect(out.reviews.find((r) => r.id === "REV-000003")).toMatchObject({ counted: false, reason: "linked-account" });
  });

  it("links that do not touch the subject's authors change nothing", () => {
    const { ctx } = makeEnv({ root: CONTENT });
    const before = deriveFinding(bundle(ctx.repo!, F), deriveCtx(ctx));
    run(ctx.db, "INSERT INTO controls (scope, value, reason, by, at) VALUES ('cluster:c2', ?, 'ring', 'maint', ?)", JSON.stringify({ members: [9000002, 9000003] }), ctx.now().toISOString());
    expect(deriveFinding(bundle(ctx.repo!, F), deriveCtx(ctx))).toEqual(before);
  });
});

const designate = (object: string, at: string, over: Record<string, unknown> = {}) => ({
  op: "auto-review.designate", object, actor: "system:auto-review", at,
  data: { job: `ARJ-${at}`, kind: "finding", content_hash: `h-${at}`, verdict: "valid", severity: "medium", confidence: 0.9, duplicate_of: null, citations: [], reasoning: "checked", model: "m", cost_micros: 1, effect: "decides", at, proof_related: false, ...over },
});

describe("F1: an unchanged re-designation keeps its original `at`", () => {
  it("keeps `at` for the same verdict, severity and effect, and moves it when any of them changes", () => {
    const { ctx } = makeEnv({ root: CONTENT });
    const at = () => get<{ at: string }>(ctx.db, "SELECT at FROM designations WHERE object = ?", F)!.at;
    replayAutoReview(ctx, designate(F, "2026-12-10T10:00:00.000Z"));
    replayAutoReview(ctx, designate(F, "2026-12-11T10:00:00.000Z"));
    expect(at()).toBe("2026-12-10T10:00:00.000Z");
    // Other fields of the re-review are still taken.
    expect(get<{ job: string }>(ctx.db, "SELECT job FROM designations WHERE object = ?", F)!.job).toBe("ARJ-2026-12-11T10:00:00.000Z");
    replayAutoReview(ctx, designate(F, "2026-12-12T10:00:00.000Z", { severity: "high" }));
    expect(at()).toBe("2026-12-12T10:00:00.000Z");
    replayAutoReview(ctx, designate(F, "2026-12-13T10:00:00.000Z", { severity: "high", verdict: "invalid" }));
    expect(at()).toBe("2026-12-13T10:00:00.000Z");
    replayAutoReview(ctx, designate(F, "2026-12-14T10:00:00.000Z", { severity: "high", verdict: "invalid", effect: "provisional" }));
    expect(at()).toBe("2026-12-14T10:00:00.000Z");
  });
});

describe("KNOWN-1: a designation is bound to the finding record it judged", () => {
  it("is not applied once the finding record changes; a legacy row without a hash still applies", () => {
    const { ctx } = makeEnv({ root: CONTENT });
    const judged = findingContentHash(bundle(ctx.repo!, F));
    replayAutoReview(ctx, designate(F, "2026-12-10T10:00:00.000Z", { finding_hash: judged }));
    expect(get<{ finding_hash: string }>(ctx.db, "SELECT finding_hash FROM designations WHERE object = ?", F)!.finding_hash).toBe(judged);
    expect(deriveCtx(ctx).designation?.(F)).toMatchObject({ verdict: "valid", severity: "medium" });

    const amended = withFinding(ctx.repo!, F, { claimed_severity: "critical" });
    ctx.repo = amended;
    expect(deriveCtx(ctx).designation?.(F)).toBeUndefined();
    expect(deriveFinding(bundle(amended, F), deriveCtx(ctx)).designation).toBeUndefined();

    run(ctx.db, "UPDATE designations SET finding_hash = NULL WHERE object = ?", F);
    expect(deriveCtx(ctx).designation?.(F)).toMatchObject({ verdict: "valid" });
  });

  it("binds a live designation to the record sent at dispatch, not the record when the result arrives", async () => {
    const env = makeEnv({ root: CONTENT });
    env.ctx.policy = structuredClone(env.ctx.policy);
    env.ctx.policy.quorum.auto_review_min_swarm_reviews = 0;
    const jobs: AutoReviewJob[] = [];
    env.ctx.autoReview = { functionName: "test", model: "test-model", invoke: async (_f, p) => void jobs.push(p), log: () => {} };
    importRepo(env.ctx, "enable");
    backfill(env.ctx, { kind: "finding" }, "operator:test", "bf");
    await dispatch(env.ctx);
    const job = jobs.find((j) => j.object === "FND-000004")!;
    expect(job).toBeDefined();
    const sent = findingContentHash(bundle(env.ctx.repo!, "FND-000004"));
    expect(get<{ finding_hash: string }>(env.ctx.db, "SELECT finding_hash FROM auto_review_jobs WHERE id = ?", job.job_id)!.finding_hash).toBe(sent);

    // The author amends the finding while the review is in flight.
    importRepo(env.ctx, "amend", "system:import", withFinding(env.ctx.repo!, "FND-000004", { claimed_severity: "critical" }));
    const result = { verdict: "valid", severity: "medium", confidence: 0.8, duplicate_of: null, reasoning: "Checked against the excerpts.", citations: job.citations.map((c) => ({ pin: c.pin, path: c.path, check: "supports" })) };
    const out = applyResult(env.ctx, { type: "auto-review.result", job_id: job.job_id, ok: true, result, input_citations: job.citations, cost_micros: 10, model: "test-model" }, "r");
    expect(out.state).toBe("done");
    expect(get<{ finding_hash: string }>(env.ctx.db, "SELECT finding_hash FROM designations WHERE object = 'FND-000004'")!.finding_hash).toBe(sent);
    // Judged the old record: not applied to the amended one, and the amended content is queued for a fresh review.
    expect(deriveCtx(env.ctx).designation?.("FND-000004")).toBeUndefined();
    expect(all(env.ctx.db, "SELECT id FROM auto_review_jobs WHERE object = 'FND-000004' AND state = 'queued'")).toHaveLength(1);
    const audit = get<{ data: string }>(env.ctx.db, "SELECT data FROM audit WHERE op = 'auto-review.designate' AND object = 'FND-000004'")!;
    expect(JSON.parse(audit.data).finding_hash).toBe(sent);
  });
});

describe("F3: follow-up credit requires the finding's lease on that task", () => {
  const ASKER = 9000002;
  const setupCredit = () => {
    const { ctx } = makeEnv({ root: CONTENT });
    const now = ctx.now().toISOString();
    const insertTask = (id: string, subject: string) =>
      run(ctx.db, `INSERT INTO tasks (id, kind, title, scope, skill_track, min_tier, slots, points_basis, base_state, synthetic, subject, subject_round, subject_authors, available_at, imported_at)
        VALUES (?, 'lead-research', 't', 's', 'research', 'T1', 1, 'fixed', 'open', 1, ?, 1, ?, ?, ?)`, id, subject, JSON.stringify([ASKER]), now, now);
    insertTask("TSK-900001", "LEAD-auto-FND-000004-1");
    insertTask("TSK-900002", "LEAD-auto-FND-000004-2");
    const insertLease = (id: string, task: string, holder: number) =>
      run(ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
        VALUES (?, ?, 1, ?, 'lead-research', '{}', ?, ?, ?, ?, 'fulfilled', ?)`, id, task, holder, now, now, now, now, now);
    insertLease("LSE-900001", "TSK-900001", 9000005);
    insertLease("LSE-900002", "TSK-900002", 9000005);
    insertLease("LSE-900003", "TSK-900001", 9000099);
    const pp = { ...(POLICY.points as object), follow_up_credit: 100, version: "points-test" } as never;
    const credit = (patch: Record<string, unknown>) => {
      const repo = withFinding(loadRepo(CONTENT), F, patch);
      const b = bundle(repo, F) as FindingBundle;
      const outcome = { ...deriveFinding(b, deriveCtx(ctx, repo)), state: "accepted" as const };
      return followUpCredit(ctx, [b], [outcome], pp).map((d) => ({ person: d.person, subject: d.subject, centipoints: d.centipoints }));
    };
    return { credit };
  };

  it("pays when the lease was issued for the named task and held by an author", () => {
    const { credit } = setupCredit();
    expect(credit({ task: "TSK-900001", lease: "LSE-900001" })).toEqual([{ person: ASKER, subject: F, centipoints: 100 }]);
  });

  it("pays nothing without a lease, for a lease on another task, for an unknown lease or for another person's lease", () => {
    const { credit } = setupCredit();
    expect(credit({ task: "TSK-900001" })).toEqual([]);
    expect(credit({ task: "TSK-900001", lease: "LSE-900002" })).toEqual([]);
    expect(credit({ task: "TSK-900001", lease: "LSE-999999" })).toEqual([]);
    expect(credit({ task: "TSK-900001", lease: "LSE-900003" })).toEqual([]);
  });
});
