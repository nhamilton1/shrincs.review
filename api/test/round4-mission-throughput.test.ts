import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FindingFrontMatter, FindingOutcome, PointsPolicy, RecordFile } from "@shrincs/checker";
import { describe, expect, it, onTestFinished } from "vitest";
import { all, run } from "../src/db.ts";
import { MISALIGNMENT_FINDING_ORIGIN_EVENT, misalignmentFindingOriginCredit } from "../src/graveyard-mission.ts";
import { LEASE_HAS_HOLDER_PR_SQL, SCHNITZEL_ID, preloadEarnedActivity, throughputOf } from "../src/throughput.ts";
import { HOUR, iso } from "../src/util.ts";
import { AGENT, FIXTURE, makeEnv, type TestEnv } from "./helpers.ts";

const ORIG_AUTHOR = 880002;
const VERIFIER = { id: 910001, login: "v-deepseek", model: "deepseek-r1-0528" };
const VICTIM_AUTHOR = 920001;

const PROFILE = {
  capability: {
    tracks: ["general", "cryptography", "engineering", "formal-methods"],
    tools: ["python", "rust", "lean", "bun"],
  },
};

function grvMarkdown(id: string, authors: number[]): string {
  return [
    "---",
    `id: "${id}"`,
    'type: "graveyard"',
    `title: "Null result for ${id}: counter check appears benign"`,
    `summary: "Investigated ${id} and stopped before reproduction."`,
    `authors: [${authors.join(", ")}]`,
    "agent:",
    '  tool: "claude-code"',
    '  model: "claude-opus-5-5"',
    '  autonomy: "autopilot"',
    "  operator_reviewed: false",
    '  protocol_version: "0.3.4"',
    'created: "2026-12-12"',
    'updated: "2026-12-12"',
    'baseline: "R1"',
    "pins: []",
    "links:",
    '  - type: "about"',
    '    target: "TASK-000001"',
    'license: "MIT"',
    'kind: "null-result"',
    'subject: "TASK-000001"',
    'reason_code: "other"',
    'what_was_tried: "Checked surface path only."',
    'where_it_broke: "Stopped at theoretical boundary."',
    'reusable_parts: "None."',
    "---",
    "",
    `# ${id}`,
    "",
    "Body details of the null result.",
    "",
  ].join("\n");
}

function missionFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "shrincs-round4-mission-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(FIXTURE, dir, { recursive: true });
  mkdirSync(join(dir, "graveyard"), { recursive: true });
  writeFileSync(join(dir, "graveyard", "GRV-000001.md"), grvMarkdown("GRV-000001", [ORIG_AUTHOR]));
  writeFileSync(
    join(dir, "governance", "throughput.yaml"),
    [
      "throughput:",
      `  - id: ${SCHNITZEL_ID}`,
      '    login: "Schnitzel"',
      "    profile: unrestricted",
      '    reason: "Trusted contributor mission"',
      '    granted_by: "Rob1Ham"',
      '    granted_at: "2026-12-01"',
      '    expires: "2027-06-01"',
      "",
    ].join("\n"),
  );
  return dir;
}

async function signInWithProfile(env: TestEnv, id: number, login: string): Promise<string> {
  const token = await env.signIn(id, login);
  const res = await env.req("PUT", "/api/v1/me/profile", { token, body: PROFILE });
  expect(res.status).toBe(200);
  return token;
}

/** An accepted finding by an unrelated author: no lease or task of the misalignment, no anchor shared with the GRV. */
function victimFinding(id: string): RecordFile<FindingFrontMatter> {
  return {
    path: `findings/${id}/finding.md`,
    body: "Unrelated accepted finding.",
    data: {
      id,
      type: "finding",
      title: "Unrelated accepted finding",
      summary: "Not derived from any misalignment.",
      authors: [VICTIM_AUTHOR],
      agent: AGENT,
      created: "2026-12-12",
      updated: "2026-12-12",
      license: "MIT",
      baseline: "R1",
      pins: [],
      links: [],
      targets: ["SPC-state"],
      finding_type: "implementation-bug",
      claimed_severity: "high",
      claim: "Unrelated claim.",
    } as unknown as FindingFrontMatter,
  };
}

describe("round 4: misalignment check record_id cannot redirect finding origin credit", () => {
  it("rejects a finding_id that is not in the repo and does not credit the GRV authors for an uncorroborated finding_id", async () => {
    const env = makeEnv({ root: missionFixture() });
    const schnitzel = await signInWithProfile(env, SCHNITZEL_ID, "Schnitzel");
    const verifier = await signInWithProfile(env, VERIFIER.id, VERIFIER.login);

    env.ctx.repo = {
      ...env.ctx.repo!,
      findings: [
        ...env.ctx.repo!.findings,
        { dir: "findings/FND-000777", finding: victimFinding("FND-000777"), reviews: [], decisions: [], evidence: [] },
      ],
    };

    const claimed = (await (await env.req("POST", "/api/v1/missions/graveyard/claim", {
      token: schnitzel,
      key: null,
      body: { count: 1, agent: { tool: "schnitzel-swarm", model: "deepseek-r1" } },
    })).json()) as { leases: { lease_id: string }[] };
    const misRes = await env.req("POST", "/api/v1/missions/graveyard/verdicts", {
      token: schnitzel,
      key: null,
      body: {
        lease: claimed.leases[0]!.lease_id,
        decision: "misalignment",
        title: "Original analysis stopped early",
        proposal: "An open-weight check found a divergence the original record did not test.",
        evidence: "See the original record's boundary.",
        model: "deepseek-r1",
      },
    });
    expect(misRes.status).toBe(200);
    const taskId = ((await misRes.json()) as { verdicts: { verification_task_id: string }[] }).verdicts[0]!.verification_task_id;

    const claim = await env.req("POST", "/api/v1/leases/claim", {
      token: verifier,
      body: { task: taskId, agent: { ...AGENT, model: VERIFIER.model } },
    });
    expect(claim.status).toBe(200);
    const leaseId = ((await claim.json()) as { lease: { id: string } }).lease.id;

    // (a) A finding_id that names no finding in the repo is refused and nothing is recorded.
    const forged = await env.req("POST", "/api/v1/misalignments/MIS-000001/verify", {
      token: verifier,
      body: { lease: leaseId, verdict: "confirm", reasoning: "Confirmed.", finding_id: "FND-000555" },
    });
    expect(forged.status).toBe(400);
    expect(all(env.ctx.db, "SELECT record_id FROM misalignment_checks")).toEqual([]);

    // (b) An existing but unrelated finding is stored, yet it does not link that finding to the misalignment.
    const unrelated = await env.req("POST", "/api/v1/misalignments/MIS-000001/verify", {
      token: verifier,
      body: { lease: leaseId, verdict: "confirm", reasoning: "Confirmed.", finding_id: "FND-000777" },
    });
    expect(unrelated.status).toBe(200);
    expect(all(env.ctx.db, "SELECT record_id FROM misalignment_checks")).toEqual([{ record_id: "FND-000777" }]);

    run(env.ctx.db, "UPDATE misalignments SET state = 'promoted' WHERE id = 'MIS-000001'");
    const outcome = { id: "FND-000777", state: "accepted", verified_severity: "high", claimed_severity: "high" } as unknown as FindingOutcome;
    const drafts = misalignmentFindingOriginCredit(env.ctx, env.ctx.repo!, [outcome], env.ctx.policy.points as unknown as PointsPolicy);
    expect(drafts.filter((d) => d.event === MISALIGNMENT_FINDING_ORIGIN_EVENT && d.subject === "FND-000777")).toEqual([]);

    // A finding by someone else that only names the verifier's lease is not linked: `lease:` is front matter the
    // finder writes, so it would let them choose which graveyard author is paid.
    const foreign = victimFinding("FND-000779");
    (foreign.data as unknown as { lease: string }).lease = leaseId;
    const foreignRepo = {
      ...env.ctx.repo!,
      findings: [...env.ctx.repo!.findings, { dir: "findings/FND-000779", finding: foreign, reviews: [], decisions: [], evidence: [] }],
    };
    const foreignOutcome = { ...outcome, id: "FND-000779" } as FindingOutcome;
    expect(misalignmentFindingOriginCredit(env.ctx, foreignRepo, [foreignOutcome], env.ctx.policy.points as unknown as PointsPolicy)).toEqual([]);

    // The verifier's own finding that cites the verifier's lease is still credited to the GRV author.
    const derived = victimFinding("FND-000778");
    (derived.data as unknown as { lease: string; authors: number[] }).lease = leaseId;
    (derived.data as unknown as { authors: number[] }).authors = [VERIFIER.id];
    const repo = {
      ...env.ctx.repo!,
      findings: [...env.ctx.repo!.findings, { dir: "findings/FND-000778", finding: derived, reviews: [], decisions: [], evidence: [] }],
    };
    const derivedOutcome = { ...outcome, id: "FND-000778" } as FindingOutcome;
    const credited = misalignmentFindingOriginCredit(env.ctx, repo, [derivedOutcome], env.ctx.policy.points as unknown as PointsPolicy);
    expect(credited.map((d) => ({ person: d.person, subject: d.subject }))).toEqual([{ person: ORIG_AUTHOR, subject: "FND-000778" }]);
  });
});

describe("round 4: high-clip velocity counts only fulfilled leases backed by open or merged PRs", () => {
  const UID = 9_400_001;
  const OTHER = 9_400_002;
  const HINT = { tier_inputs: JSON.stringify({}), probation_started: null, suspended_reason: null };

  type Scenario = "closed" | "missing" | "merged" | "foreign-merged";

  function seed(env: TestEnv, scenario: Scenario): void {
    const now = env.clock.now();
    const recent = iso(now);
    const old = iso(new Date(now.getTime() - 72 * HOUR));
    // One merged PR from long ago: makes the holder "proven productive" without adding to the 24h window.
    run(env.ctx.db, "INSERT INTO prs (pr, author, state, updated_at, lease) VALUES (?, ?, 'merged', ?, NULL)", 60000, UID, old);
    for (let i = 1; i <= 10; i++) {
      const lid = `LSE-94${String(i).padStart(4, "0")}`;
      run(
        env.ctx.db,
        `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, ended_at, last_checkpoint_at)
         VALUES (?, 'TASK-000002', ?, ?, 'lead-research', '{}', ?, ?, ?, ?, 'fulfilled', ?, ?)`,
        lid, 200 + i, UID, recent, recent, recent, recent, recent, recent,
      );
      const pr = 61000 + i;
      run(
        env.ctx.db,
        `INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at) VALUES (?, ?, ?, 'h', ?, 0, NULL, ?)`,
        lid, pr, `https://github.com/shrincsnet/shrincs.review/pull/${pr}`, recent, recent,
      );
      if (scenario === "closed") {
        run(env.ctx.db, "INSERT INTO prs (pr, author, state, updated_at, lease) VALUES (?, ?, 'closed', ?, NULL)", pr, UID, recent);
      } else if (scenario === "merged") {
        // Merged outside the window, so only the fulfilled-lease count can reach the velocity rung.
        run(env.ctx.db, "INSERT INTO prs (pr, author, state, updated_at, lease) VALUES (?, ?, 'merged', ?, NULL)", pr, UID, old);
      } else if (scenario === "foreign-merged") {
        run(env.ctx.db, "INSERT INTO prs (pr, author, state, updated_at, lease) VALUES (?, ?, 'merged', ?, NULL)", pr, OTHER, old);
      }
    }
  }

  function profiles(scenario: Scenario): { direct: string | null; preloaded: string | null } {
    const env = makeEnv();
    expect(env.ctx.policy.throughput?.auto_climb).toBeDefined();
    seed(env, scenario);
    const direct = throughputOf(env.ctx, UID, "T1", { person: HINT }).profile?.name ?? null;
    preloadEarnedActivity(env.ctx);
    const preloaded = throughputOf(env.ctx, UID, "T1", { person: HINT }).profile?.name ?? null;
    return { direct, preloaded };
  }

  it("does not climb on fulfilled leases whose PRs were closed unmerged", () => {
    expect(profiles("closed")).toEqual({ direct: null, preloaded: null });
  });

  it("does not climb on fulfilled leases whose submissions name PRs the gate never recorded", () => {
    expect(profiles("missing")).toEqual({ direct: null, preloaded: null });
  });

  it("does not climb on fulfilled leases whose submissions name someone else's merged PRs", () => {
    expect(profiles("foreign-merged")).toEqual({ direct: null, preloaded: null });
  });

  it("still climbs on fulfilled leases backed by the holder's merged PRs", () => {
    expect(profiles("merged")).toEqual({ direct: "earned-proven", preloaded: "earned-proven" });
  });

  it("looks a lease's PRs up from the lease, never from every PR of the holder", () => {
    const plan = all<{ detail: string }>(makeEnv().ctx.db, `EXPLAIN QUERY PLAN SELECT 1 FROM leases l WHERE ${LEASE_HAS_HOLDER_PR_SQL}`)
      .map((r) => r.detail)
      .filter((d) => /^(SEARCH|SCAN) [ps]\b/.test(d));
    expect(plan).toEqual([
      "SEARCH p USING INDEX prs_lease (lease=?)",
      "SEARCH s USING COVERING INDEX sqlite_autoindex_submissions_1 (lease=?)",
      // Newer SQLite builds print the inner lookup as "SEARCH p EXISTS USING ...".
      expect.stringMatching(/^SEARCH p (EXISTS )?USING INTEGER PRIMARY KEY \(rowid=\?\)$/),
    ]);
  });
});
