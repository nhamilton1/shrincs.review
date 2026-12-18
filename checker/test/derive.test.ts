import { describe, expect, it } from "vitest";
import { defaultContext, deriveAll, deriveFinding, deriveGraveyard, deriveNodeStatus, nodeAcceptedAt, type DeriveContext } from "../src/derive.ts";
import type { CommonFrontMatter, GraveyardFrontMatter, RecordFile, ReviewFrontMatter } from "../src/model.ts";
import { findingPoints, type PointsPolicy } from "../src/points.ts";
import { bundle, common, conRec, ctx, decisionRec, emptyRepo, findingData, policy, rec, reviewRec } from "./fixtures.ts";

const F = "FND-000001";
const human = { agent: { tool: "t", model: "m", autonomy: "supervised" as const, operator_reviewed: true, protocol_version: "0.1.0" }, human_confirmed: true };

describe("initial consensus (§5.11 step 2)", () => {
  it("accepts at the highest level with full quorum", () => {
    const o = deriveFinding(bundle(findingData(F), [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "valid")]), ctx());
    expect(o.state).toBe("accepted");
    expect(o.verified_severity).toBe("medium");
    expect(o.support).toBe(3);
  });
  it("verifies a lower severity when quorum exists only there", () => {
    const b = bundle(findingData(F), [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid", "low"), reviewRec(F, 4, "valid", "low")]);
    expect(deriveFinding(b, ctx()).verified_severity).toBe("low");
  });
  it("wait barrier blocks acceptance below the claim while initial leases are active", () => {
    const b = bundle(findingData(F), [reviewRec(F, 2, "valid", "low"), reviewRec(F, 3, "valid", "low")]);
    expect(deriveFinding(b, ctx({}, { activeReviewLeases: () => 1 })).state).toBe("in-review");
    expect(deriveFinding(b, ctx({}, { activeReviewLeases: () => 0 })).verified_severity).toBe("low");
  });
  it("excludes self-review, co-authors, repeat reviewers and wrong-round reviews", () => {
    const f = findingData(F, { authors: [1, 5] });
    const reviews = [
      reviewRec(F, 1, "valid"),
      reviewRec(F, 5, "valid"),
      reviewRec(F, 2, "valid", "medium", { created: "2026-12-02" }),
      reviewRec(F, 2, "valid", "medium", { created: "2026-12-03" }),
      reviewRec(F, 3, "valid", "medium", { review_round: 2 }),
    ];
    const o = deriveFinding(bundle(f, reviews), ctx());
    // Classified in (created, id) order.
    expect(o.reviews.map((r) => r.reason)).toEqual(["self-review", "co-author", "wrong-round", undefined, "duplicate-reviewer"]);
    expect(o.state).toBe("in-review");
  });
  it("excludes conflicted and externally flagged reviewers; no self-declared affiliation rule (ADR 0019)", () => {
    const reviews = [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "valid")];
    const c = ctx({ 2: { conflicted: true } }, { notCounted: (id) => (id === reviews[2]?.data.id ? "ring" : undefined) });
    expect(deriveFinding(bundle(findingData(F), reviews), c).reviews.map((r) => r.reason)).toEqual(["conflict-register", undefined, "ring"]);
  });
  it("where browser confirmations are known, human_confirmed in the review counts only with one", () => {
    const f = findingData(F, { claimed_severity: "high" });
    const reviews = [reviewRec(F, 2, "valid", "high"), reviewRec(F, 3, "valid", "high"), reviewRec(F, 4, "valid", "high", human)];
    const badge = { 4: { badge: true } };
    expect(deriveFinding(bundle(f, reviews), ctx(badge, { humanConfirmed: () => false })).verified_severity).toBe("medium");
    const confirmed = ctx(badge, { humanConfirmed: (id, reviewer) => id === reviews[2]!.data.id && reviewer === 4 });
    expect(deriveFinding(bundle(f, reviews), confirmed).verified_severity).toBe("high");
  });
  it("high claims need a human badge holder (supervised/manual and confirmed)", () => {
    const f = findingData(F, { claimed_severity: "high" });
    const plain = [reviewRec(F, 2, "valid", "high"), reviewRec(F, 3, "valid", "high"), reviewRec(F, 4, "valid", "high")];
    expect(deriveFinding(bundle(f, plain), ctx()).verified_severity).toBe("medium");
    const auto = [...plain.slice(0, 2), reviewRec(F, 4, "valid", "high", { agent: { ...human.agent, autonomy: "autopilot" }, human_confirmed: true })];
    expect(deriveFinding(bundle(f, auto), ctx({ 4: { badge: true } })).verified_severity).toBe("medium");
    const withHuman = [...plain.slice(0, 2), reviewRec(F, 4, "valid", "high", human)];
    const o = deriveFinding(bundle(f, withHuman), ctx({ 4: { badge: true } }));
    expect(o.verified_severity).toBe("high");
    expect(o.badge_met).toBe(true);
  });
  it("refutes with Q(claimed) refutations and no support", () => {
    const b = bundle(findingData(F), [reviewRec(F, 2, "invalid"), reviewRec(F, 3, "not-reproducible"), reviewRec(F, 4, "out-of-scope")]);
    const o = deriveFinding(b, ctx());
    expect(o.state).toBe("refuted");
    expect(o.refutation_kind).toBe("standard");
  });
  it("counts trivial in the refute bucket and sets refutation_kind based on trivial plurality or designation", () => {
    const bTriv = bundle(findingData(F, { claimed_severity: "informational" }), [
      reviewRec(F, 2, "trivial", "informational"),
      reviewRec(F, 3, "trivial", "informational"),
    ]);
    const oTriv = deriveFinding(bTriv, ctx());
    expect(oTriv.state).toBe("refuted");
    expect(oTriv.refutation_kind).toBe("trivial");

    // Plurality: 2 trivial vs 1 invalid -> trivial; tie (1 trivial vs 1 invalid) -> standard.
    const bPlural = bundle(findingData(F, { claimed_severity: "informational" }), [
      reviewRec(F, 2, "trivial", "informational"),
      reviewRec(F, 3, "trivial", "informational"),
      reviewRec(F, 4, "invalid", "informational"),
    ]);
    expect(deriveFinding(bPlural, ctx()).refutation_kind).toBe("trivial");

    const bTie = bundle(findingData(F, { claimed_severity: "informational" }), [
      reviewRec(F, 2, "trivial", "informational"),
      reviewRec(F, 3, "invalid", "informational"),
    ]);
    expect(deriveFinding(bTie, ctx())).toMatchObject({ state: "refuted", refutation_kind: "standard" });

    // Auto-review trivial designation on medium decides refuted with refutation_kind: "trivial".
    const bDes = bundle(findingData(F, { claimed_severity: "medium" }), []);
    const oDes = deriveFinding(bDes, ctx({}, {
      designation: () => ({
        object: F, verdict: "trivial", severity: null, duplicate_of: null,
        effect: "decides", confirmed: false, at: "2026-12-16T00:00:00Z",
      }),
    }));
    expect(oDes).toMatchObject({ state: "refuted", refutation_kind: "trivial" });

    // Asymmetric high/critical rejection loophole closed: invalid, out-of-scope, trivial on high/critical stay provisional until confirmed.
    for (const v of ["invalid", "out-of-scope", "trivial"] as const) {
      const bHigh = bundle(findingData(F, { claimed_severity: "high" }), []);
      const unconfirmed = deriveFinding(bHigh, ctx({}, {
        designation: () => ({
          object: F, verdict: v, severity: null, duplicate_of: null,
          effect: "decides", confirmed: false, at: "2026-12-16T00:00:00Z",
        }),
      }));
      expect(unconfirmed.state, `${v} unconfirmed`).toBe("in-review");
      expect(unconfirmed.designation?.effect, `${v} effect`).toBe("provisional");

      const confirmed = deriveFinding(bHigh, ctx({}, {
        designation: () => ({
          object: F, verdict: v, severity: null, duplicate_of: null,
          effect: "provisional", confirmed: true, at: "2026-12-16T00:00:00Z",
        }),
      }));
      expect(confirmed.state, `${v} confirmed`).toBe("refuted");
      expect(confirmed.refutation_kind, `${v} refutation_kind`).toBe(v === "trivial" ? "trivial" : "standard");
    }

    // Object designation with trivial maps to rejected defensively.
    const n = conRec("a") as unknown as RecordFile<CommonFrontMatter>;
    expect(deriveNodeStatus(n, [], ctx({}, {
      designation: () => ({
        object: "CON-a", verdict: "trivial", severity: null, duplicate_of: null,
        effect: "decides", confirmed: false, at: "2026-12-16T00:00:00Z",
      }),
    }))).toBe("rejected");
  });
  it("unanimous 3x T2+ refutation refutes high claims without a badge holder", () => {
    const f = findingData(F, { claimed_severity: "critical" });
    const rs = [reviewRec(F, 2, "invalid"), reviewRec(F, 3, "invalid"), reviewRec(F, 4, "invalid")];
    expect(deriveFinding(bundle(f, rs), ctx()).state).toBe("refuted");
    expect(deriveFinding(bundle(f, rs), ctx({ 2: { tier: "T1" } })).state).toBe("in-review");
  });
  it("duplicate needs 2 votes for the same finding (3 incl. T3/badge for high)", () => {
    const rs = [reviewRec(F, 2, "duplicate-of"), reviewRec(F, 3, "duplicate-of")];
    const o = deriveFinding(bundle(findingData(F), rs), ctx());
    expect(o.state).toBe("duplicate");
    expect(o.duplicate_of).toBe("FND-000009");
    const high = findingData(F, { claimed_severity: "high" });
    const three = [...rs, reviewRec(F, 4, "duplicate-of")];
    expect(deriveFinding(bundle(high, three), ctx()).state).toBe("in-review");
    expect(deriveFinding(bundle(high, three), ctx({ 4: { tier: "T3" } })).state).toBe("duplicate");
    expect(deriveFinding(bundle(high, three), ctx({ 4: { tier: "T4" } })).state).toBe("duplicate");
    expect(deriveFinding(bundle(high, three), ctx({ 4: { tier: "T5" } })).state).toBe("duplicate");
  });
  it("flags a rescope when half the support is valid-narrower", () => {
    const b = bundle(findingData(F), [reviewRec(F, 2, "valid-narrower"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "valid")]);
    expect(deriveFinding(b, ctx()).rescope_proposed).toBe(false);
    const b2 = bundle(findingData(F), [reviewRec(F, 2, "valid-narrower"), reviewRec(F, 3, "valid-narrower"), reviewRec(F, 4, "valid")]);
    expect(deriveFinding(b2, ctx()).rescope_proposed).toBe(true);
  });
  it("echo-review flag raises the quorum by one", () => {
    const rs = [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid", "low"), reviewRec(F, 4, "valid", "low")];
    const o = deriveFinding(bundle(findingData(F), rs), ctx({}, { echoReview: (id) => id === rs[2]?.data.id }));
    // Medium now needs 3 (only 1 supports medium); low needs 3, which all three reviews meet.
    expect(o.verified_severity).toBe("low");
    expect(o.quorum_needed).toBe(3);
  });
});

describe("escalation and supermajority (steps 3–4)", () => {
  const split = [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "invalid")];
  it("conflict → escalated-review (or contested before slots open)", () => {
    expect(deriveFinding(bundle(findingData(F), split), ctx()).state).toBe("escalated-review");
    expect(deriveFinding(bundle(findingData(F), split), ctx({}, { escalationOpened: () => false })).state).toBe("contested");
  });
  it("accepts on supermajority once escalation closes", () => {
    const rs = [...split, reviewRec(F, 5, "valid"), reviewRec(F, 6, "valid")];
    const o = deriveFinding(bundle(findingData(F), rs), ctx({}, { escalationClosed: () => true }));
    expect(o.state).toBe("accepted");
    expect(o.escalated).toBe(true);
  });
  it("refutes on supermajority", () => {
    const rs = [reviewRec(F, 2, "valid"), reviewRec(F, 3, "invalid"), reviewRec(F, 4, "invalid"), reviewRec(F, 5, "invalid"), reviewRec(F, 6, "invalid")];
    expect(deriveFinding(bundle(findingData(F), rs), ctx({}, { escalationClosed: () => true })).state).toBe("refuted");
  });
  it("refutes at exactly two thirds: 4/6 rounds to 0.67 (ADR 0008, owner decision 2026-12-10)", () => {
    const rs = [reviewRec(F, 2, "valid"), reviewRec(F, 3, "invalid"), reviewRec(F, 4, "invalid"), reviewRec(F, 5, "invalid"), reviewRec(F, 6, "invalid"), reviewRec(F, 7, "valid")];
    expect(deriveFinding(bundle(findingData(F), rs), ctx({}, { escalationClosed: () => true })).state).toBe("refuted");
  });
  it("step 4 duplicate supermajority on a high claim requires a qualifying T3 or badge vote", () => {
    const high = findingData(F, { claimed_severity: "high" });
    const rs = [
      reviewRec(F, 2, "duplicate-of"),
      reviewRec(F, 3, "duplicate-of"),
      reviewRec(F, 4, "duplicate-of"),
      reviewRec(F, 5, "duplicate-of", "high", { duplicate_of: "FND-000010" }),
    ];
    const closed = ctx({}, { escalationClosed: () => true });
    expect(deriveFinding(bundle(high, rs), closed).state).toBe("maintainer-decision");
    expect(deriveFinding(bundle(high, rs), ctx({ 4: { tier: "T3" } }, { escalationClosed: () => true })).state).toBe("duplicate");
    expect(deriveFinding(bundle(high, rs), ctx({ 4: { badge: true } }, { escalationClosed: () => true })).state).toBe("duplicate");
  });
  it("goes to maintainer-decision without supermajority, then a DEC- decides", () => {
    const rs = [...split, reviewRec(F, 5, "invalid"), reviewRec(F, 6, "valid")];
    const c = ctx({}, { escalationClosed: () => true });
    expect(deriveFinding(bundle(findingData(F), rs), c).state).toBe("maintainer-decision");
    const dec = decisionRec(F, { kind: "contested-adjudication", outcome: "accepted", verified_severity: "low" });
    const o = deriveFinding(bundle(findingData(F), rs, [dec]), c);
    expect(o.state).toBe("accepted");
    expect(o.verified_severity).toBe("low");
    expect(o.decided_by).toBe(dec.data.id);
  });
});

describe("decisions and withdrawal (REQ-412, REQ-413)", () => {
  const accepted = [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "valid")];
  it("veto/reopen → reopened with round+1; old-round reviews stop counting", () => {
    for (const kind of ["veto", "reopen"] as const) {
      const o = deriveFinding(bundle(findingData(F), accepted, [decisionRec(F, { kind, outcome: "reopened" })]), ctx());
      expect(o.state).toBe("reopened");
      expect(o.review_round).toBe(2);
      expect(o.reviews.every((r) => r.reason === "wrong-round")).toBe(true);
    }
  });
  it("fresh-round reviews are evaluated after a reopen", () => {
    const r2 = [5, 6, 7].map((p) => reviewRec(F, p, "invalid", "medium", { review_round: 2 }));
    const o = deriveFinding(bundle(findingData(F), [...accepted, ...r2], [decisionRec(F, { kind: "reopen", outcome: "reopened" })]), ctx());
    expect(o.state).toBe("refuted");
  });
  it("review_round_new sets the round explicitly; the amendment input sets round 2", () => {
    const o = deriveFinding(bundle(findingData(F), [], [decisionRec(F, { kind: "appeal", outcome: "upheld", review_round_new: 4 })]), ctx());
    expect(o.review_round).toBe(4);
    expect(deriveFinding(bundle(findingData(F, { review_round: 2 }), accepted), ctx()).state).toBe("in-review");
  });
  it("redaction is terminal", () => {
    expect(deriveFinding(bundle(findingData(F), accepted, [decisionRec(F, { kind: "redaction", outcome: "redacted" })]), ctx()).state).toBe("redacted");
  });
  it("withdrawal before a decision → withdrawn; after acceptance it is ignored", () => {
    const w = (created: string) => rec(`findings/${F}/withdrawal.md`, { id: F, reason_code: "wrong-assumption", authors: [1], created });
    const early = { ...bundle(findingData(F), [reviewRec(F, 2, "invalid", "medium", { created: "2026-12-02" })]), withdrawal: w("2026-12-03") };
    const o = deriveFinding(early, ctx());
    expect(o.state).toBe("withdrawn");
    expect(o.withdrawn_after_refutation).toBe(true);
    const free = { ...bundle(findingData(F), []), withdrawal: w("2026-12-03") };
    expect(deriveFinding(free, ctx()).withdrawn_after_refutation).toBe(false);
    const late = { ...bundle(findingData(F), accepted), withdrawal: w("2026-12-09") };
    expect(deriveFinding(late, ctx()).state).toBe("accepted");
  });
});

describe("node status (REQ-1108) and graveyard (REQ-341, REQ-342)", () => {
  const nodeReview = (subject: string, reviewer: number, verdict: "valid" | "invalid", extra: Partial<ReviewFrontMatter> = {}) =>
    rec(`reviews/REV-00${reviewer}000.md`, { ...reviewRec(subject, reviewer, verdict).data, subject, ...extra } as ReviewFrontMatter);
  it("2 supporting → accepted, 2 refuting → rejected, own reviews don't count, deprecated wins", () => {
    const n = conRec("a");
    expect(deriveNodeStatus(n, [], ctx())).toBe("draft");
    expect(deriveNodeStatus(n, [nodeReview("CON-a", 2, "valid"), nodeReview("CON-a", 3, "valid")], ctx())).toBe("accepted");
    expect(deriveNodeStatus(n, [nodeReview("CON-a", 1, "valid"), nodeReview("CON-a", 3, "valid")], ctx())).toBe("draft");
    expect(deriveNodeStatus(n, [nodeReview("CON-a", 2, "invalid"), nodeReview("CON-a", 3, "invalid")], ctx())).toBe("rejected");
    expect(deriveNodeStatus(conRec("a", { deprecated: true }), [], ctx())).toBe("deprecated");
    expect(deriveNodeStatus(n, [], ctx(), ["CON-b"])).toBe("deprecated");
  });
  it("explainer modules need a human badge approval when explainer_badge_approvals > 0", () => {
    const exp = rec("explainer/modules/EXP-01-a.md", common("EXP-01-a", "explainer") as unknown as CommonFrontMatter);
    const two = [nodeReview("EXP-01-a", 2, "valid"), nodeReview("EXP-01-a", 3, "valid")];
    const base = ctx();
    const strict = { ...base.policy, quorum: { ...base.policy.quorum, deliverables: { ...base.policy.quorum.deliverables, explainer_badge_approvals: 1 } } };
    expect(deriveNodeStatus(exp, two, { ...base, policy: strict })).toBe("draft");
    expect(deriveNodeStatus(exp, [two[0]!, nodeReview("EXP-01-a", 3, "valid", human)], { ...ctx({ 3: { badge: true } }), policy: strict })).toBe("accepted");
    // ADR 0032: off at launch, two supporting reviews accept an explainer module.
    expect(deriveNodeStatus(exp, two, ctx())).toBe("accepted");
  });
  it("derives graveyard entries for refuted, duplicate and withdrawn findings and abandoned leases", () => {
    const refuted = bundle(findingData(F), [reviewRec(F, 2, "not-reproducible"), reviewRec(F, 3, "not-reproducible"), reviewRec(F, 4, "invalid")]);
    const repo = emptyRepo({ findings: [refuted] });
    const outcomes = repo.findings.map((b) => deriveFinding(b, ctx()));
    const g = deriveGraveyard(repo, outcomes, [
      { id: "LSE-000007", task: "TASK-000001", holder: 9, release_reason: "blocked-tool", outcome_note: "Tried Lean; toolchain broke.", at: "2026-12-04" },
      { id: "LSE-000008", task: "TASK-000001", holder: 9, release_reason: "time-exhausted", outcome_note: "", at: "2026-12-04" },
    ]);
    expect(g.map((e) => [e.id, e.kind, e.reason_code])).toEqual([
      [`GRV-auto-${F}`, "refuted-finding", "not-reproducible"],
      ["GRV-auto-LSE-000007", "abandoned-approach", "blocked-tool"],
    ]);
  });
  it("auto-accepts merged null-result graveyard records when null_result_object_reviews_required is 0 unless disputed or invalidated (#3980)", () => {
    const grv = (id: string, kind: GraveyardFrontMatter["kind"] = "null-result", extra: Record<string, unknown> = {}) =>
      rec(`graveyard/${id}.md`, {
        ...common(id, "graveyard", extra), kind, subject: "TASK-000001", reason_code: "other", what_was_tried: "x", where_it_broke: "y",
      } as unknown as GraveyardFrontMatter) as unknown as RecordFile<CommonFrontMatter>;
    const g = grv("GRV-000101");
    const base = ctx();
    const withRequired = (n: number) => ({ ...base, policy: { ...base.policy, quorum: { ...base.policy.quorum, deliverables: { ...base.policy.quorum.deliverables, null_result_object_reviews_required: n } } } });
    // (a) 0 required reviews and 0 reviews -> accepted immediately on merge, dated on created.
    expect(deriveNodeStatus(g, [], withRequired(0))).toBe("accepted");
    expect(nodeAcceptedAt(g, [], withRequired(0))).toBe("2026-12-01T23:59:59.999Z");
    // Supporting reviews keep it accepted.
    expect(deriveNodeStatus(g, [nodeReview("GRV-000101", 2, "valid")], withRequired(0))).toBe("accepted");
    // (b) When null_result_object_reviews_required > 0, normal quorum applies (0 or 1 review stays draft).
    expect(deriveNodeStatus(g, [], withRequired(2))).toBe("draft");
    expect(nodeAcceptedAt(g, [], withRequired(2))).toBeUndefined();
    expect(deriveNodeStatus(g, [nodeReview("GRV-000101", 2, "valid")], withRequired(2))).toBe("draft");
    expect(deriveNodeStatus(g, [nodeReview("GRV-000101", 2, "valid"), nodeReview("GRV-000101", 3, "valid")], withRequired(2))).toBe("accepted");
    // (c) A counted disputing review stops auto-acceptance; two refuting reviews reject it.
    expect(deriveNodeStatus(g, [nodeReview("GRV-000101", 2, "invalid")], withRequired(0))).toBe("draft");
    expect(nodeAcceptedAt(g, [nodeReview("GRV-000101", 2, "invalid")], withRequired(0))).toBeUndefined();
    expect(deriveNodeStatus(g, [nodeReview("GRV-000101", 2, "valid"), nodeReview("GRV-000101", 3, "invalid")], withRequired(0))).toBe("draft");
    expect(deriveNodeStatus(g, [nodeReview("GRV-000101", 2, "invalid"), nodeReview("GRV-000101", 3, "invalid")], withRequired(0))).toBe("rejected");
    const dupReview = rec("reviews/REV-002001.md", { ...reviewRec("GRV-000101", 2, "duplicate-of").data, subject: "GRV-000101" } as ReviewFrontMatter);
    expect(deriveNodeStatus(g, [dupReview], withRequired(0))).toBe("draft");
    // Self-review is not counted and does not dispute.
    expect(deriveNodeStatus(g, [nodeReview("GRV-000101", 1, "invalid")], withRequired(0))).toBe("accepted");
    // Deprecation, supersession, rejecting designation, and rejecting/redacting/vetoing decisions prevent acceptance.
    expect(deriveNodeStatus(grv("GRV-000101", "null-result", { deprecated: true }), [], withRequired(0))).toBe("deprecated");
    expect(deriveNodeStatus(g, [], withRequired(0), ["GRV-000102"])).toBe("deprecated");
    expect(deriveNodeStatus(g, [], withRequired(0), [], [decisionRec("GRV-000101", { kind: "contested-adjudication", outcome: "rejected" })])).toBe("rejected");
    expect(deriveNodeStatus(g, [], withRequired(0), [], [decisionRec("GRV-000101", { kind: "veto", outcome: "reopened" })])).toBe("draft");
    expect(deriveNodeStatus(g, [], withRequired(0), [], [decisionRec("GRV-000101", { kind: "redaction", outcome: "redacted" })])).toBe("deprecated");
    // Failed refutations still require reviews even when null_result_object_reviews_required is 0.
    expect(deriveNodeStatus(grv("GRV-000103", "failed-refutation"), [], withRequired(0))).toBe("draft");
  });
  it("deriveAll runs the whole rule with a repo-only context", () => {
    const repo = emptyRepo({
      findings: [bundle(findingData(F), [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "valid")])],
      nodes: [conRec("a")],
      governance: { maintainers: [], badges: [], exceptions: [{ id: 2, login: "x", tier: "T3", reason: "r", issue: 7, granted_by: "m", granted_at: "2026-12-01", expires: "2027-03-01" }], conflicts: [] },
    });
    const all = deriveAll(repo, defaultContext(policy, repo, new Date("2026-12-10T00:00:00Z")));
    expect(all.findings[0]?.state).toBe("accepted");
    expect(all.findings[0]?.reviews[0]?.tier).toBe("T3");
    // Expired: back to the default tier.
    const later = deriveAll(repo, defaultContext(policy, repo, new Date("2027-03-01T00:00:00Z")));
    expect(later.findings[0]?.reviews[0]?.tier).toBe("T1");
    expect(all.nodes["CON-a"]).toBe("draft");
    expect(all.rule_version).toBe(policy.quorum.version);
  });
  it("nodeAcceptedAt uses accepted_since instead of earlier provisional/advisory des.at (#38130)", () => {
    const tvs = rec("crosstest/vectors/TVS-000801.md", common("TVS-000801", "test-vector-set") as unknown as CommonFrontMatter);
    const provisionalConfirmedCtx = ctx({}, {
      designation: () => ({
        object: "TVS-000801",
        verdict: "valid",
        severity: null,
        duplicate_of: null,
        effect: "provisional",
        confirmed: true,
        at: "2026-12-01T10:00:00Z",
        accepted_since: "2026-12-05T12:00:00Z",
      }),
    });
    expect(nodeAcceptedAt(tvs, [], provisionalConfirmedCtx)).toBe("2026-12-05T12:00:00.000Z");

    const node = conRec("proof-node");
    const advisoryVerifiedCtx = ctx({}, {
      designation: () => ({
        object: "CON-proof-node",
        verdict: "valid",
        severity: null,
        duplicate_of: null,
        effect: "decides",
        confirmed: false,
        proof_related: true,
        prover_verified: true,
        at: "2026-12-01T10:00:00Z",
        accepted_since: "2026-12-05T14:00:00Z",
      }),
    });
    expect(nodeAcceptedAt(node, [], advisoryVerifiedCtx)).toBe("2026-12-05T14:00:00.000Z");
  });
});

describe("needs-info designation falls back to the normal quorum rule after the policy window (issue #43896)", () => {
  const G = "FND-000910";
  const hours = policy.quorum.needs_info_fallback_hours ?? 24;
  const des = (at: string) => ({
    object: G, verdict: "needs-info" as const, severity: null, duplicate_of: null,
    effect: "decides" as const, confirmed: false, at,
  });
  const validReviews = () => [
    reviewRec(G, 2, "valid", "medium"),
    reviewRec(G, 3, "valid", "medium"),
    reviewRec(G, 4, "valid", "medium"),
  ];
  const twoStage = (at: string, extra: Partial<DeriveContext> = {}) =>
    ctx({}, { requireFinalAutoReview: true, designation: () => des(at), ...extra });
  const finding = findingData(G, { claimed_severity: "medium" });

  it("stalls while the window has not elapsed, then accepts the unanimous quorum outcome", () => {
    // des.at = 2026-12-10T00:00:00Z, ctx.now = 2026-12-10T00:00:00Z -> not elapsed
    expect(deriveFinding(bundle(finding, validReviews()), twoStage("2026-12-10T00:00:00Z")).state).toBe("in-review");
    const later = ctx({}, {
      requireFinalAutoReview: true, designation: () => des("2026-12-08T00:00:00Z"),
      now: new Date("2026-12-10T00:00:00Z"),
    });
    const b = bundle(finding, validReviews());
    const out = deriveFinding(b, later);
    expect(out.state).toBe("accepted");
    expect(out.verified_severity).toBe("medium");
    expect(out.designation?.verdict).toBe("needs-info");
    expect(out.designation?.applied).toBe(false);
    expect(out.explanation).toContain(`after ${hours} hours with unanimous counted reviews`);
    // Once the fallback accepts it, the normal ledger pays the finder and matched valid reviewers.
    const paid = findingPoints(b, out, policy.points as unknown as PointsPolicy, { ctx: later });
    expect(paid.some((p) => p.event === "finding-accepted" && p.centipoints > 0)).toBe(true);
    expect(paid.some((p) => p.event === "review-matched" && p.centipoints > 0)).toBe(true);
  });

  it("does not fall back without unanimous counted reviews or when the policy disables it", () => {
    const split = [...validReviews().slice(0, 2), reviewRec(G, 4, "invalid", "medium")];
    const c = ctx({}, { requireFinalAutoReview: true, designation: () => des("2026-12-08T00:00:00Z"), now: new Date("2026-12-10T00:00:00Z") });
    expect(deriveFinding(bundle(finding, split), c).state).toBe("escalated-review");

    const disabledContext: DeriveContext = {
      ...ctx(),
      policy: { ...policy, quorum: { ...policy.quorum, needs_info_fallback_hours: 0 } },
      requireFinalAutoReview: true,
      designation: () => des("2026-12-08T00:00:00Z"),
      now: new Date("2026-12-10T00:00:00Z"),
    };
    expect(deriveFinding(bundle(finding, validReviews()), disabledContext).state).toBe("in-review");
  });

  it("falls back to unanimous refutations and duplicates too", () => {
    const c = ctx({}, { requireFinalAutoReview: true, designation: () => des("2026-12-08T00:00:00Z"), now: new Date("2026-12-10T00:00:00Z") });
    const refute = [reviewRec(G, 2, "invalid", "medium"), reviewRec(G, 3, "invalid", "medium")];
    expect(deriveFinding(bundle(finding, refute), c).state).toBe("refuted");
    const dup = [reviewRec(G, 2, "duplicate-of", "medium"), reviewRec(G, 3, "duplicate-of", "medium")];
    const dupOut = deriveFinding(bundle(finding, dup), c);
    expect(dupOut.state).toBe("duplicate");
    expect(dupOut.duplicate_of).toBe("FND-000009");
  });
});
