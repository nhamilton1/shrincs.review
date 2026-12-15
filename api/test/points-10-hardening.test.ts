import { describe, expect, it } from "vitest";
import { deriveFinding, type AgentDeclaration, type CommonFrontMatter, type FindingBundle, type FindingFrontMatter, type GraveyardFrontMatter, type PointsPolicy, type RecordFile, type RepoContent, type ReviewFrontMatter } from "@shrincs/checker";
import { confirmDesignation } from "../src/autoreview.ts";
import { setControl } from "../src/controls.ts";
import { all, run } from "../src/db.ts";
import { misalignmentFindingOriginCredit, requireSchnitzel } from "../src/graveyard-mission.ts";
import { postLedger } from "../src/ops.ts";
import { ACCEPTED_EVENTS, personRow } from "../src/people.ts";
import { desiredLedger, settleLedger } from "../src/settle.ts";
import { SCHNITZEL_ID, isSchnitzel } from "../src/throughput.ts";
import { AGENT, makeEnv } from "./helpers.ts";

const BLOB = "a".repeat(64);

const TEST_AGENT: AgentDeclaration = { ...AGENT, autonomy: "supervised" };

function makeSimpleFindingBundle(id: string, author: number, reviewers: number[], extra: Partial<FindingFrontMatter> = {}): FindingBundle {
  const f: RecordFile<FindingFrontMatter> = {
    path: `findings/${id}/finding.md`,
    body: "body",
    data: {
      id,
      type: "finding",
      title: "Test finding",
      summary: "Summary",
      authors: [author],
      created: "2026-12-10",
      updated: "2026-12-10",
      baseline: "R0",
      agent: TEST_AGENT,
      license: "MIT",
      pins: [{ pin: "PIN-R0-bip", path: "SHRINCS.md", blob: BLOB }],
      finding_type: "impl-bug",
      claim: "claim",
      targets: ["SPC-fxmss"],
      claimed_severity: "low",
      severity_argument: "low impact",
      assumptions: [],
      evidence: "ev",
      finder_confidence: 0.9,
      prior_art: "none",
      task: "unsolicited-finding",
      lease: "LSE-000001",
      ...extra,
    },
  };
  const reviews: RecordFile<ReviewFrontMatter>[] = reviewers.map((rev, idx) => ({
    path: `findings/${id}/reviews/REV-80000${idx + 1}.md`,
    body: "ok",
    data: {
      id: `REV-80000${idx + 1}`,
      type: "review",
      title: "Review",
      summary: "Valid",
      authors: [rev],
      created: "2026-12-10",
      updated: "2026-12-10",
      baseline: "R0",
      agent: TEST_AGENT,
      license: "MIT",
      subject: id,
      subject_blob_sha: BLOB,
      review_round: 1,
      lease: `LSE-00010${idx + 1}`,
      verdict: "valid",
      severity_assessment: { level: "low", definition: "low" },
      reproduction: "reproduced",
      reviewer_confidence: 0.9,
    },
  }));
  return { dir: `findings/${id}`, finding: f, reviews, decisions: [], evidence: [] };
}

describe("points-10 API hardening: settlement history, T2 null-result exclusion, Schnitzel expiry, deliverable confirmation & misalignment anchor check", () => {
  it("suppresses review payouts for clustered, violation-flagged, and second-account-linked pairs in settlement", async () => {
    const env = makeEnv();
    await env.signIn(8101, "authorA");
    await env.signIn(8102, "clusteredRev");
    await env.signIn(8103, "secondAcctRev");
    await env.signIn(8104, "violationRev");
    await env.signIn(8105, "honestRev");
    await env.signIn(8106, "honestRev2");
    await env.signIn(8107, "honestRev3");

    setControl(env.ctx, "cluster:test-ring", { members: [8101, 8102] }, "ring", "u1");
    env.ctx.governance.conflicts.push({
      id: 8103,
      login: "secondAcctRev",
      relationship: "second account of authorA",
      source: "test",
      date: "2026-12-15",
    });
    run(
      env.ctx.db,
      "INSERT INTO review_history (reviewer, author, subject, at, matched, violation, source) VALUES (8104, 8101, 'FND-000001', '2026-12-09', 1, 1, 'test')",
    );

    const repo: RepoContent = {
      ...env.ctx.repo!,
      // Linked reviews also leave quorum (DeriveContext.notCounted), so three honest reviews carry the finding.
      findings: [makeSimpleFindingBundle("FND-810001", 8101, [8102, 8103, 8104, 8105, 8106, 8107])],
    };
    const drafts = desiredLedger(env.ctx, repo);
    const paidReviewers = drafts.filter((d) => d.subject === "FND-810001" && d.event === "review-matched").map((d) => d.person);
    expect(paidReviewers.sort()).toEqual([8105, 8106, 8107]);
  });

  it("excludes auto-accepted 0-review null-results from ACCEPTED_EVENTS so 1 null-result PR cannot promote T1 -> T2", async () => {
    expect(ACCEPTED_EVENTS.has("null-result-accepted")).toBe(false);
    const env = makeEnv();
    await env.signIn(8201, "nullfarmer");
    postLedger(env.ctx, { person: 8201, centipoints: 60, event: "null-result-accepted", subject: "GRV-820001" }, "test", "r-null-1");
    expect(personRow(env.ctx, 8201)?.tier).toBe("T1");
  });

  it("counts web-digest-accepted and web-topic-accepted toward accepted_outputs and accepted_distinct_days (#38106)", async () => {
    expect(ACCEPTED_EVENTS.has("web-digest-accepted")).toBe(true);
    expect(ACCEPTED_EVENTS.has("web-topic-accepted")).toBe(true);
    const env = makeEnv();
    await env.signIn(8202, "websynth");
    env.clock.t = Date.parse("2026-12-10T10:00:00.000Z");
    postLedger(env.ctx, { person: 8202, centipoints: 200, event: "web-digest-accepted", subject: "DIG-820001" }, "test", "r-dig-1");
    env.clock.t = Date.parse("2026-12-11T10:00:00.000Z");
    postLedger(env.ctx, { person: 8202, centipoints: 600, event: "web-topic-accepted", subject: "TOP-820001" }, "test", "r-top-1");
    const inputs = JSON.parse(personRow(env.ctx, 8202)?.tier_inputs ?? "{}") as Record<string, unknown>;
    expect(inputs.accepted_outputs).toBe(2);
    expect(inputs.accepted_distinct_days).toBe(2);
  });

  it("honors governance/throughput.yaml grant expiry on isSchnitzel(person, ctx) and requireSchnitzel", async () => {
    const env = makeEnv();
    await env.signIn(SCHNITZEL_ID, "Schnitzel");
    env.ctx.governance.throughput = [
      {
        id: SCHNITZEL_ID,
        login: "Schnitzel",
        profile: "unrestricted",
        reason: "mission",
        granted_by: "Rob1Ham",
        granted_at: "2026-12-01",
        expires: "2027-03-13",
      },
    ];
    expect(isSchnitzel(SCHNITZEL_ID, env.ctx)).toBe(true);
    expect(() => requireSchnitzel(env.ctx, SCHNITZEL_ID)).not.toThrow();

    // Advance clock past 2027-03-13 -> privileges expire unless renewed or emergency-granted!
    env.clock.t = Date.parse("2027-03-14T00:00:00.000Z");
    expect(isSchnitzel(SCHNITZEL_ID, env.ctx)).toBe(false);
    expect(() => requireSchnitzel(env.ctx, SCHNITZEL_ID)).toThrow(/schnitzel-only/);

    // Short emergency control restores access until control expiry.
    setControl(env.ctx, `throughput:${SCHNITZEL_ID}`, { profile: "unrestricted", expires: "2027-03-16T00:00:00.000Z", reason: "ext", by: "u1" }, "ext", "u1");
    expect(isSchnitzel(SCHNITZEL_ID, env.ctx)).toBe(true);
  });

  it("holds unverified TVS-* auto-review designations unpaid until a maintainer confirms them", async () => {
    const env = makeEnv();
    await env.signIn(8301, "vecauthor");
    const tvs: RecordFile<CommonFrontMatter> = {
      path: "crosstest/vectors/TVS-830001.md",
      body: "vectors",
      data: {
        id: "TVS-830001",
        type: "test-vector-set",
        title: "Vectors",
        summary: "Summary",
        authors: [8301],
        created: "2026-12-14",
        updated: "2026-12-14",
        baseline: "R0",
        targets: ["SPC-fxmss"],
      } as unknown as CommonFrontMatter,
    };
    env.ctx.repo = { ...env.ctx.repo!, nodes: [...env.ctx.repo!.nodes, tvs] };
    run(
      env.ctx.db,
      `INSERT INTO designations (object, kind, job, content_hash, verdict, severity, confidence, duplicate_of, citations, reasoning, model, cost_micros, effect, confirmed_by, confirmed_at, at, proof_related)
       VALUES ('TVS-830001', 'object', 'JOB-1', 'h1', 'valid', NULL, 0.82, NULL, '[]', 'Schema looks plausible, but the harness output could not be verified.', 'claude', 100, 'decides', NULL, NULL, '2026-12-14T10:00:00Z', 0)`,
    );

    settleLedger(env.ctx, env.ctx.repo, "settle-before-confirm");
    expect(all(env.ctx.db, "SELECT * FROM ledger WHERE subject = 'TVS-830001'")).toHaveLength(0);

    confirmDesignation(env.ctx, "TVS-830001", "u1", "ran vector harness locally", "req-confirm-tvs");
    const rows = all<{ person: number; centipoints: number; event: string }>(
      env.ctx.db,
      "SELECT person, centipoints, event FROM ledger WHERE subject = 'TVS-830001'",
    );
    expect(rows).toEqual([{ person: 8301, centipoints: 1200, event: "vectors-accepted" }]);
  });

  it("blocks spoofed misalignment linkHit origin credit when the finding shares no concrete target or pin with the promoted GRV-*", () => {
    const env = makeEnv();
    run(
      env.ctx.db,
      `INSERT INTO misalignments (id, grv_id, mission_lease, proposer, title, proposal, evidence, declared_model, task_id, state, created_at)
       VALUES ('MIS-840001', 'GRV-840001', 'GML-1', 750999, 't', 'p', NULL, 'm', 'TASK-840001', 'promoted', '2026-12-14T00:00:00Z')`,
    );
    const grv: RecordFile<GraveyardFrontMatter> = {
      path: "graveyard/GRV-840001.md",
      body: "held",
      data: {
        id: "GRV-840001",
        type: "graveyard",
        title: "GRV",
        summary: "held",
        authors: [8401],
        created: "2026-12-12",
        updated: "2026-12-12",
        baseline: "R0",
        agent: TEST_AGENT,
        license: "MIT",
        kind: "null-result",
        subject: "SPC-fxmss",
        reason_code: "claim-survived",
        what_was_tried: "t",
        where_it_broke: "b",
      },
    };
    const spoofBundle = makeSimpleFindingBundle("FND-840001", 8402, [8403, 8404], {
      targets: ["COD-flockroot-unrelated"],
      pins: [{ pin: "PIN-R0-flockroot", path: "src/lib.rs", blob: BLOB }],
      links: [{ type: "derived-from", target: "GRV-840001" }],
    });
    const legitBundle = makeSimpleFindingBundle("FND-840002", 8402, [8403, 8404], {
      targets: ["SPC-fxmss"],
      links: [{ type: "derived-from", target: "GRV-840001" }],
    });
    const repo: RepoContent = { ...env.ctx.repo!, graveyard: [grv], findings: [spoofBundle, legitBundle] };
    const dctx = {
      policy: env.ctx.policy,
      now: env.ctx.now(),
      people: () => ({ tier: "T2" as const, badge: false }),
    };
    const outcomes = repo.findings.map((b) => deriveFinding(b, dctx));
    const credits = misalignmentFindingOriginCredit(env.ctx, repo, outcomes, env.ctx.policy.points as unknown as PointsPolicy);
    expect(credits.map((c) => [c.person, c.subject, c.centipoints])).toEqual([[8401, "FND-840002", 45]]);
  });
});
