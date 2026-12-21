import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  escalationClosedFromSnapshot,
  requireFinalAutoReviewFromSnapshot,
  reviewRecordedAtFromSnapshot,
  type ApiSnapshot,
} from "@shrincs/checker";
import { snapshotProblems } from "../../scripts/ops/site-snapshot-source.ts";
import { activeLeaseRows, dayBuckets } from "../src/lib/dashboard.ts";
import {
  buildEffectiveAtBySeq,
  computePersonVelocity,
  computeWorkSplit,
} from "../src/lib/leaderboard-telemetry.ts";
import {
  echoReviewFromSnapshot,
  humanConfirmedFromSnapshot,
  notCountedFromSnapshot,
  type SnapshotDeriveExtras,
} from "../src/lib/snapshot-derive.ts";
import { trimSnapshotForSite } from "../src/lib/snapshot-trim.ts";

const fixturePath = new URL("../../tests/fixtures/api-snapshot.json", import.meta.url);
const baseFixture = JSON.parse(readFileSync(fixturePath, "utf8")) as ApiSnapshot & Record<string, unknown>;

function richSnapshot(withReviewRecordedAt = true): ApiSnapshot & SnapshotDeriveExtras & Record<string, unknown> {
  return {
    ...structuredClone(baseFixture),
    generated_at: "2026-12-12T21:40:00Z",
    follow_ups: [
      {
        id: "LEAD-auto-FND-000001-1",
        source: "FND-000001",
        targets: ["SPC-0001"],
        state: "proposed",
        promoted_to: null,
        credited: [9000001],
        points: 0,
        title: { _untrusted: true, boundary: "deadbeef", content: "<<<UNTRUSTED_deadbeef>>>\nhuge\n<<<END_UNTRUSTED_deadbeef>>>" },
        question: { _untrusted: true, boundary: "deadbeef", content: "<<<UNTRUSTED_deadbeef>>>\n" + "x".repeat(50_000) + "\n<<<END_UNTRUSTED_deadbeef>>>" },
        why: null,
      } as unknown as NonNullable<ApiSnapshot["follow_ups"]>[number],
    ],
    execution_attestations: [
      {
        object: "FND-000001",
        content_hash: "abcdef0123456789abcdef0123456789",
        job_type: "cargo-test",
        status: "passed",
        exit_code: 0,
        duration_s: 42,
        toolchain_digest: "sha256:1234",
        log_excerpt: "HUGE RUNNER LOG ".repeat(1000),
        check_url: "https://github.com/shrincsnet/shrincs.review/actions/runs/1",
        at: "2026-12-10T11:00:00Z",
        delivery_key: "deliv-123",
      },
    ],
    designations: [
      {
        object: "FND-000001",
        kind: "finding",
        verdict: "valid",
        severity: "medium",
        confidence: 0.92,
        duplicate_of: null,
        citations: [
          {
            pin: "PIN-0001",
            path: "src/shrincs.c",
            lines: "10-20",
            check: "verified-exact",
            note: "unused citation note text",
            panel_counts: { supports: 2, contradicts: 1, "not-found": 0 },
          },
        ],
        reasoning: "Confirmed memory safety bug.",
        model: "m1+m2+m3",
        cost_usd: 0.45,
        effect: "decides",
        status: "confirmed",
        confirmed_by: "u9000001",
        confirmed_at: "2026-12-10T11:30:00Z",
        at: "2026-12-10T11:15:00Z",
        automatic: true,
        advisory: false,
        proof_related: true,
        prover_verification: {
          at: "2026-12-10T11:20:00Z",
          by: "prover-bot",
          evidence: "large proof transcript",
        },
      } as unknown as NonNullable<ApiSnapshot["designations"]>[number],
    ],
    mirrors: {
      publications: [
        {
          finding_id: "FND-000001",
          mirror_key: "mk-1",
          mirror_repo: "shrincsnet/review-libshrincs",
          kind: "issue",
          github_number: 12,
          github_url: "https://github.com/shrincsnet/review-libshrincs/issues/12",
          branch: "fix/12",
          pinned_commit: "a".repeat(40),
          state: "open",
          published_at: "2026-12-10T10:00:00Z",
          updated_at: "2026-12-10T11:00:00Z",
        },
      ],
      feedback: [
        {
          id: "MF-1",
          finding_id: "FND-000001",
          mirror_key: "mk-1",
          mirror_repo: "shrincsnet/review-libshrincs",
          github_number: 12,
          actor_github_id: 9000001,
          actor_login: "alice-fixture",
          actor_tier: "upstream_maintainer",
          authoritative: true,
          usefulness: "useful",
          disposition: "confirmed",
          severity_signal: null,
          body: {
            _untrusted: true,
            object_id: "MF-1",
            author_id: 9000001,
            boundary: "01234567",
            content: "<<<UNTRUSTED_01234567>>>\nThanks!\n<<<END_UNTRUSTED_01234567>>>",
          },
          labels: ["bug", "triage"],
          second_look_task: null,
          created_at: "2026-12-10T11:30:00Z",
        },
      ],
    },
    people: baseFixture.people.map((p, idx) =>
      idx === 0
        ? {
            ...p,
            throughput: {
              profile: "high",
              expires: "2026-12-31T00:00:00Z",
              source: "earned" as const,
              limits: { active_leases: 20, claims_per_hour: 40 },
            },
          }
        : p,
    ),
    escalations_closed: [{ finding: "FND-000002", round: 1 }],
    require_final_auto_review: true,
    human_confirmations: [{ review: "REV-000001", person: 9000001 }],
    not_counted: [{ review: "REV-000002", reason: "linked-account" }],
    echo_reviews: ["REV-000003"],
    ...(withReviewRecordedAt ? { review_recorded_at: { "REV-000001": "2026-12-10T11:00:00Z" } } : {}),
  };
}

describe("trimSnapshotForSite", () => {
  it("strips follow_ups and unused sub-fields without mutating the input", () => {
    const raw = richSnapshot(true);
    const before = JSON.stringify(raw);
    const trimmed = trimSnapshotForSite(raw) as unknown as Record<string, unknown>;

    // Original input is untouched.
    expect(JSON.stringify(raw)).toBe(before);

    // Top-level follow_ups is stripped.
    expect("follow_ups" in trimmed).toBe(false);

    // Active vs non-active lease trimming.
    const leases = trimmed.leases as Record<string, unknown>[];
    const active = leases.find((l) => l.state === "active")!;
    const released = leases.find((l) => l.state === "released")!;
    expect("slot" in active).toBe(false);
    expect("hard_deadline" in active).toBe(false);
    expect("points_locked" in active).toBe(false);
    expect("reserved_ids" in active).toBe(false); // review_recorded_at is present
    expect(active.agent_declared).toEqual({
      tool: "fixture-agent-cli",
      model: "fixture-model-active",
      autonomy: "supervised",
    });
    expect(Array.isArray(active.notes)).toBe(true);
    expect((active.notes as { content: string }[]).length).toBe(1);
    expect((active.notes as { content: string }[])[0]!.content).toBe("");

    expect("slot" in released).toBe(false);
    expect("hard_deadline" in released).toBe(false);
    expect("points_locked" in released).toBe(false);
    expect("notes" in released).toBe(false);
    expect("agent_declared" in released).toBe(false);
    expect("submissions" in released).toBe(false);
    expect("last_heartbeat_at" in released).toBe(false);
    expect("expires_at" in released).toBe(false);
    expect("extensions_used" in released).toBe(false);
    expect(released.release_reason).toBe("blocked-knowledge");

    // Execution attestations drop log_excerpt and delivery_key.
    const att = (trimmed.execution_attestations as Record<string, unknown>[])[0]!;
    expect("log_excerpt" in att).toBe(false);
    expect("delivery_key" in att).toBe(false);
    expect(att).toMatchObject({
      object: "FND-000001",
      job_type: "cargo-test",
      status: "passed",
      exit_code: 0,
      duration_s: 42,
      toolchain_digest: "sha256:1234",
      content_hash: "abcdef0123456789abcdef0123456789",
      at: "2026-12-10T11:00:00Z",
      check_url: "https://github.com/shrincsnet/shrincs.review/actions/runs/1",
    });

    // Designations drop cost_usd, kind, automatic, citation check/note, prover_verification by/evidence.
    const des = (trimmed.designations as Record<string, unknown>[])[0]!;
    expect("cost_usd" in des).toBe(false);
    expect("kind" in des).toBe(false);
    expect("automatic" in des).toBe(false);
    expect(des.citations).toEqual([
      {
        pin: "PIN-0001",
        path: "src/shrincs.c",
        lines: "10-20",
        panel_counts: { supports: 2, contradicts: 1, "not-found": 0 },
      },
    ]);
    expect(des.prover_verification).toEqual({ at: "2026-12-10T11:20:00Z" });
    expect(des.reasoning).toBe("Confirmed memory safety bug.");

    // Audit drops prev_hash and request_id, keeps hash and all displayed fields.
    const audit0 = (trimmed.audit as Record<string, unknown>[])[0]!;
    expect("prev_hash" in audit0).toBe(false);
    expect("request_id" in audit0).toBe(false);
    expect(typeof audit0.hash).toBe("string");

    // Mirrors drop unused metadata while keeping github_url and feedback display fields.
    const mirrors = trimmed.mirrors as { publications: Record<string, unknown>[]; feedback: Record<string, unknown>[] };
    expect("mirror_key" in mirrors.publications[0]!).toBe(false);
    expect("branch" in mirrors.publications[0]!).toBe(false);
    expect("published_at" in mirrors.publications[0]!).toBe(false);
    expect("updated_at" in mirrors.publications[0]!).toBe(false);
    expect(mirrors.publications[0]!.github_url).toBe("https://github.com/shrincsnet/review-libshrincs/issues/12");
    expect("mirror_key" in mirrors.feedback[0]!).toBe(false);
    expect("labels" in mirrors.feedback[0]!).toBe(false);
    expect("created_at" in mirrors.feedback[0]!).toBe(false);
    expect(mirrors.feedback[0]!.disposition).toBe("confirmed");

    // People drop throughput.limits, keep profile/expires/source.
    const person0 = (trimmed.people as { throughput?: Record<string, unknown> }[])[0]!;
    expect(person0.throughput).toEqual({
      profile: "high",
      expires: "2026-12-31T00:00:00Z",
      source: "earned",
    });

    // Tasks drop flagged.
    const flaggedTask = (trimmed.tasks as Record<string, unknown>[]).find((t) => t.id === "TASK-000003")!;
    expect("flagged" in flaggedTask).toBe(false);
  });

  it("preserves lease reserved_ids when review_recorded_at is absent (legacy snapshot fallback)", () => {
    const raw = richSnapshot(false);
    raw.leases[1] = { ...raw.leases[1]!, reserved_ids: ["REV-000123"] };
    const trimmed = trimSnapshotForSite(raw);
    expect(trimmed.leases[1]!.reserved_ids).toEqual(["REV-000123"]);
  });

  it("preserves identical outputs across data.ts, snapshot-derive.ts, dashboard.ts, and leaderboard-telemetry.ts", () => {
    const raw = richSnapshot(true);
    const trimmed = trimSnapshotForSite(raw);
    const now = new Date(raw.generated_at);

    // Dashboard helpers
    expect(activeLeaseRows(trimmed.leases)).toEqual(activeLeaseRows(raw.leases));
    expect(dayBuckets(trimmed.leases, now)).toEqual(dayBuckets(raw.leases, now));

    // Snapshot derive helpers
    expect(humanConfirmedFromSnapshot(trimmed)?.("REV-000001", 9000001)).toBe(true);
    expect(humanConfirmedFromSnapshot(trimmed)?.("REV-000001", 9000002)).toBe(false);
    expect(notCountedFromSnapshot(trimmed)?.("REV-000002")).toBe("linked-account");
    expect(echoReviewFromSnapshot(trimmed)?.("REV-000003")).toBe(true);
    expect(escalationClosedFromSnapshot(trimmed)("FND-000002", 1)).toBe(true);
    expect(requireFinalAutoReviewFromSnapshot(trimmed)).toBe(true);
    expect(reviewRecordedAtFromSnapshot(trimmed)?.("REV-000001")).toBe("2026-12-10T11:00:00Z");

    // Leaderboard telemetry helpers (ledger is preserved intact, including full agent declarations)
    const rawBySeq = new Map(raw.ledger.map((e) => [e.seq, e]));
    const trimmedBySeq = new Map(trimmed.ledger.map((e) => [e.seq, e]));
    expect(buildEffectiveAtBySeq(trimmed.ledger, trimmedBySeq)).toEqual(buildEffectiveAtBySeq(raw.ledger, rawBySeq));
    expect(computePersonVelocity(trimmed.ledger, trimmedBySeq, now.getTime())).toEqual(
      computePersonVelocity(raw.ledger, rawBySeq, now.getTime()),
    );
    expect(computeWorkSplit(trimmed.ledger, trimmedBySeq)).toEqual(computeWorkSplit(raw.ledger, rawBySeq));
    expect(trimmed.ledger).toEqual(raw.ledger);
  });

  it("passes snapshotProblems() in site-snapshot-source.ts", () => {
    const raw = richSnapshot(true);
    const trimmed = trimSnapshotForSite(raw);
    const nowMs = Date.parse(raw.generated_at);
    expect(snapshotProblems(trimmed, { contentHasTasks: true }, nowMs)).toEqual([]);
  });

  it("returns non-object inputs unchanged", () => {
    expect(trimSnapshotForSite(null)).toBeNull();
    expect(trimSnapshotForSite("raw")).toBe("raw");
    expect(trimSnapshotForSite([1, 2])).toEqual([1, 2]);
  });
});
