// Values of policy/ that somebody decided. A change has to be meant: it goes together with the decision that names the new value.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { INTERVAL_KEYS, lintContent, loadGovernance, loadPolicy, replenishPolicy, TASK_KINDS, THROUGHPUT_KEYS, validateGovernance } from "../src/index.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
const ROOT = resolve(import.meta.dirname, "..", "..");
const policy = loadPolicy(ROOT) as any;

describe("the shipped policy", () => {
  it("limits accounts: open tiers, no entry requirement, 20 leases for a new one, T1 at the values of T3", () => {
    const t = policy.tiers;
    expect(t).toMatchObject({ version: "tiers-7", launch_open_tiers: true, entry_bar: { account_age_days: 0 }, new_account: { under_days: 90, lease_total: 20 } });
    expect(t.tiers.T1).toMatchObject({ leases: 12, open_prs: 200, submissions_per_day: 200 });
    expect(t.tiers.T2).toMatchObject({ accepted_outputs: 1, distinct_days: 1 });
    expect(t.tiers.T3).toMatchObject({ matched_reviews: 5, distinct_days: 1, match_rate: 0.8 });
    expect(policy.quorum.independence.reviewed_author_per_30d).toBe(0);
  });

  it("times leases and reservations", () => {
    expect(policy.leases).toMatchObject({
      version: "leases-7", pick_lease_fraction: 0.5, pick_cooldown_hours_same_task: 24, expire_after_silence_minutes: 60, max_extensions: 4,
      reservations: { ttl_seconds: 180, max_active_per_person: 1, max_per_person_per_hour: 15 },
      ttl_hours: { "area-review": 24, "object-review": 12, "finding-review": 24, "lead-research": 24, "graph-curation": 6, reproduce: 12, "crosstest-vectors": 24 },
    });
  });

  it("offers work: the window, the pool of questions, review debt, and who repeats what", () => {
    expect(policy.dispatch).toMatchObject({
      version: "dispatch-17", allow_backlog_claim: true, question_pick_delay_minutes: 120, already_reported_retire_after: 3,
      mcp_validate_draft_task_targets: true,
      active_window: {
        enabled: true, size: 1000, refill_below: 500, kinds: ["lead-research"], check_interval_seconds: 15,
        stratum_weights: { "core-protocol": 50, "core-consensus": 22, "core-node": 18, "auxiliary-apps": 10 },
      },
      review_debt: { applies_to_tiers: ["T1", "T2", "T3", "T4", "T5"] },
      misalignment: {
        initial_checks: 2, max_checks: 3, promote_threshold: 2,
        api_verify_only: true, require_explicit_verdict: true, exclude_verification_receipts: true,
      },
    });
    expect(replenishPolicy(policy)).toMatchObject({
      enabled: true, low_water: 500, target: 2000, questions_per_task: 25, max_open_sourcing_tasks: 20, per_person_concurrent: 1, per_person_tasks_per_day: 10,
      per_person_area_cooldown_hours: 24, area_kinds: ["SPC", "COD", "IMP", "CON"], min_area_lines: 5, recycle_productive_areas: true,
    });
    expect(policy.points).toMatchObject({
      version: "points-12",
      question_batch_full: 125,
      informational_finding_daily_cap: 600,
      informational_finding_daily_cap_since: "2026-12-19",
      review_match_aligned_with_penalties: true,
      misalignment_verify_matched: 25,
      exclude_meta_graveyard_findings: true,
      exclude_misalignment_receipt_graveyard: true,
    });
    expect(policy.severity.version).toBe("severity-4");
  });

  it("gives every kind with one answer to one person, and no kind that needs several independent people", () => {
    const kinds: string[] = policy.dispatch.single_answer_kinds;
    expect(kinds).toEqual(["lead-research", "proof-new", "proof-recheck", "crosstest-adapter", "model-section", "explainer-module", "graph-curation", "triage", "baseline-update"]);
    for (const k of [...policy.leases.review_kinds, "area-review", "reproduce", "crosstest-vectors", "refute-attempt", "unsolicited-finding"]) expect(kinds).not.toContain(k);
  });

  it("asks for two reviews of the swarm before the automatic one", () => {
    expect(policy.quorum).toMatchObject({ version: "quorum-4", auto_review_min_swarm_reviews: 2, needs_info_fallback_hours: 24, quorum: { medium: 2 } });
  });

  it("publishes throughput profiles: the climb, and `unrestricted` at or above `partner` in every limit", () => {
    expect(policy.throughput.version).toBe("throughput-9");
    expect(policy.throughput.auto_climb.rungs.map((r: any) => r.profile)).toEqual(["earned-proven", "earned-trusted", "earned-fleet", "earned-hyper"]);
    expect(policy.throughput.auto_climb.high_clip.enabled).toBe(true);
    const { unrestricted: u, partner } = policy.throughput.profiles;
    expect(Object.keys(u).sort()).toEqual([...THROUGHPUT_KEYS].sort());
    for (const k of THROUGHPUT_KEYS) if (partner[k] !== undefined) expect(INTERVAL_KEYS.has(k) ? u[k] <= partner[k] : u[k] >= partner[k], k).toBe(true);
  });

  it("flags words that make a model refuse, and never blocks on them", () => {
    const issues = lintContent("This vulnerability is exploitable via a crafted attack vector.", "findings/FND-099999/finding.md", policy.contentLint);
    expect(issues.some((i) => i.rule === "content.guardrail-term")).toBe(true);
    expect(issues.every((i) => i.level === "flag")).toBe(true);
  });
});

it("every task kind has its template (REQ-574)", () => {
  for (const k of TASK_KINDS) expect(existsSync(join(ROOT, "protocol", "templates", `${k}.md`)), k).toBe(true);
});

it("governance/org-admins.yaml validates, and a role that does not exist is refused", () => {
  const g = loadGovernance(ROOT);
  const issues = (x: typeof g) => validateGovernance(x).filter((i) => i.path?.includes("org-admins"));
  expect(issues(g)).toEqual([]);
  expect(issues({ ...g, org_admins: [{ id: 1, login: "x", role: "member", source: "s", date: "2026-12-11" }] } as any)).not.toEqual([]);
});
