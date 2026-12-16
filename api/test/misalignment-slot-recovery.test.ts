// Issue #39243: restore an unverified misalignment verification slot when its only closing PR is closed unmerged.
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it, onTestFinished } from "vitest";
import { PR_RECONCILE, reconcilePrs } from "../src/pr-reconcile.ts";
import { SCHNITZEL_ID } from "../src/throughput.ts";
import { MIN } from "../src/util.ts";
import { AGENT, FIXTURE, makeEnv, type TestEnv } from "./helpers.ts";

const PROFILE = { capability: { tracks: ["general", "cryptography", "engineering", "formal-methods"], tools: ["python", "rust", "lean", "bun"] } };
const ORIG_AUTHOR = 880002;
const VERIFIERS = [
  { id: 920001, login: "slot-v-deepseek", model: "deepseek-r1-0528" },
  { id: 920002, login: "slot-v-qwen", model: "qwen3-coder-480b" },
  { id: 920003, login: "slot-v-llama", model: "llama-3.3-70b-instruct" },
  { id: 920004, login: "slot-v-gemini", model: "gemini-2.5-pro" },
  { id: 920005, login: "slot-v-mistral", model: "mistral-large-2411" },
  { id: 920006, login: "slot-v-gemma", model: "gemma-3-27b-it" },
] as const;

function makeMissionFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "shrincs-slots-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(FIXTURE, dir, { recursive: true });
  mkdirSync(join(dir, "graveyard"), { recursive: true });
  writeFileSync(join(dir, "graveyard", "GRV-000001.md"), [
    "---",
    'id: "GRV-000001"',
    'type: "graveyard"',
    'title: "Null result for GRV-000001: counter check appears benign"',
    'summary: "Investigated GRV-000001 and stopped before exploit reproduction."',
    `authors: [${ORIG_AUTHOR}]`,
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
    "links: []",
    'license: "MIT"',
    'kind: "null-result"',
    'subject: "TASK-000001"',
    'reason_code: "other"',
    'what_was_tried: "Checked surface path only."',
    'where_it_broke: "Stopped at theoretical boundary."',
    'reusable_parts: "None."',
    "---",
    "",
    "# GRV-000001",
    "",
  ].join("\n"));
  writeFileSync(join(dir, "governance", "throughput.yaml"), [
    "throughput:",
    `  - id: ${SCHNITZEL_ID}`,
    '    login: "Schnitzel"',
    "    profile: unrestricted",
    '    reason: "Trusted contributor mission"',
    '    granted_by: "Rob1Ham"',
    '    granted_at: "2026-12-01"',
    '    expires: "2027-06-01"',
    "",
  ].join("\n"));
  return dir;
}

async function signInWithProfile(env: TestEnv, id: number, login: string): Promise<string> {
  const token = await env.signIn(id, login);
  expect((await env.req("PUT", "/api/v1/me/profile", { token, body: PROFILE })).status).toBe(200);
  return token;
}

async function openMisalignment() {
  const env = makeEnv({ root: makeMissionFixture() });
  const schnitzel = await signInWithProfile(env, SCHNITZEL_ID, "Schnitzel");
  const tokens: string[] = [];
  for (const v of VERIFIERS) tokens.push(await signInWithProfile(env, v.id, v.login));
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
      title: "Closed PR leaves a verification slot without a check",
      proposal: "Five checks are required; a closed unmerged PR must not hold the fifth slot.",
    },
  });
  expect(misRes.status).toBe(200);
  const created = ((await misRes.json()) as {
    verdicts: { misalignment_id: string; verification_task_id: string }[];
  }).verdicts[0]!;
  return { env, tokens, misId: created.misalignment_id, taskId: created.verification_task_id };
}

async function claimAll(env: TestEnv, tokens: readonly string[], taskId: string): Promise<string[]> {
  const leases: string[] = [];
  for (let i = 0; i < 5; i++) {
    const c = await env.req("POST", "/api/v1/leases/claim", {
      token: tokens[i]!,
      body: { task: taskId, agent: { ...AGENT, model: VERIFIERS[i]!.model } },
    });
    expect(c.status, `claim ${i}`).toBe(200);
    leases.push(((await c.json()) as { lease: { id: string } }).lease.id);
  }
  return leases;
}

const leaseState = (env: TestEnv, lease: string) =>
  env.ctx.db.prepare("SELECT state, release_reason FROM leases WHERE id = ?").get(lease) as { state: string; release_reason: string | null };
const taskState = async (env: TestEnv, taskId: string) =>
  ((await (await env.req("GET", `/api/v1/tasks/${taskId}`)).json()) as { state: string }).state;
const misDetail = async (env: TestEnv, misId: string) =>
  ((await (await env.req("GET", `/api/v1/misalignments/${misId}`)).json()) as {
    misalignment: { state: string; counts: { confirm: number; refute: number; valid_completed: number; required_checks: number } };
  }).misalignment;

describe("issue #39243: closed-unmerged PR restores an unverified verification slot", () => {
  it("releases the unrecorded fifth slot on a plain pr.closed, keeps five checks required, and promotes on the replacement check", async () => {
    const { env, tokens, misId, taskId } = await openMisalignment();
    const leases = await claimAll(env, tokens, taskId);
    for (let i = 0; i < 4; i++) {
      const res = await env.req("POST", `/api/v1/misalignments/${misId}/verify`, {
        token: tokens[i]!,
        body: { lease: leases[i]!, verdict: "confirm", reasoning: `Verifier ${i} confirms independently.` },
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { promoted: boolean }).promoted).toBe(false);
    }
    // Fifth verifier links a closing PR; it fulfills the lease before any check is recorded.
    expect((await env.internal("/internal/events", { type: "pr.opened", pr: 35135, author: VERIFIERS[4]!.id, lease: leases[4]!, checks: "passing" })).status).toBe(200);
    const sub = await env.req("POST", `/api/v1/leases/${leases[4]}/submissions`, {
      token: tokens[4]!,
      body: { pr: 35135, claim: "closed deliverable", evidence: "e", closing: true },
    });
    expect(sub.status).toBe(200);
    expect(leaseState(env, leases[4]!).state).toBe("fulfilled");
    expect(await taskState(env, taskId)).toBe("awaiting-outcome");

    // Maintainer closes the PR unmerged: plain close carries no lease_release.
    expect((await env.internal("/internal/events", { type: "pr.closed", pr: 35135 })).status).toBe(200);
    expect(leaseState(env, leases[4]!)).toEqual({ state: "released", release_reason: "no-progress" });
    expect(env.ctx.db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE lease = ? AND pr = 35135").get(leases[4]!)).toEqual({ n: 0 });
    env.clock.advance(16_000); // let the public task cache expire
    expect(await taskState(env, taskId)).toBe("open");
    expect(await misDetail(env, misId)).toMatchObject({
      state: "verifying",
      counts: { confirm: 4, refute: 0, valid_completed: 4, required_checks: 5 },
    });
    const audit = env.ctx.db.prepare("SELECT data FROM audit WHERE op = 'lease.release' AND object = ?").get(leases[4]!) as { data: string };
    expect(JSON.parse(audit.data)).toMatchObject({ pr: 35135, misalignment_id: misId, slot_restored: true, release_reason: "no-progress" });

    // A sixth verifier claims the restored slot and supplies the fifth valid check, which promotes the misalignment.
    const replacement = await env.req("POST", "/api/v1/leases/claim", {
      token: tokens[5],
      body: { task: taskId, agent: { ...AGENT, model: VERIFIERS[5]!.model } },
    });
    expect(replacement.status).toBe(200);
    const replacementLease = ((await replacement.json()) as { lease: { id: string } }).lease.id;
    const fifth = await env.req("POST", `/api/v1/misalignments/${misId}/verify`, {
      token: tokens[5],
      body: { lease: replacementLease, verdict: "confirm", reasoning: "Replacement verifier confirms independently." },
    });
    expect(fifth.status).toBe(200);
    expect(((await fifth.json()) as { promoted: boolean }).promoted).toBe(true);
    expect(await misDetail(env, misId)).toMatchObject({
      state: "promoted",
      counts: { confirm: 5, refute: 0, valid_completed: 5, required_checks: 5 },
    });
  });

  it("keeps a fulfilled lease with a recorded valid check or another open PR link", async () => {
    const withCheck = await openMisalignment();
    const leasesCheck = await claimAll(withCheck.env, withCheck.tokens, withCheck.taskId);
    const verified = await withCheck.env.req("POST", `/api/v1/misalignments/${withCheck.misId}/verify`, {
      token: withCheck.tokens[0],
      body: { lease: leasesCheck[0]!, verdict: "confirm", reasoning: "Recorded valid check." },
    });
    expect(verified.status).toBe(200);
    expect((await withCheck.env.internal("/internal/events", { type: "pr.opened", pr: 35201, author: VERIFIERS[0]!.id, lease: leasesCheck[0]!, checks: "passing" })).status).toBe(200);
    expect((await withCheck.env.req("POST", `/api/v1/leases/${leasesCheck[0]}/submissions`, {
      token: withCheck.tokens[0],
      body: { pr: 35201, claim: "c", evidence: "e", closing: true },
    })).status).toBe(200);
    expect((await withCheck.env.internal("/internal/events", { type: "pr.closed", pr: 35201 })).status).toBe(200);
    expect(leaseState(withCheck.env, leasesCheck[0]!)).toEqual({ state: "fulfilled", release_reason: null });

    const withOther = await openMisalignment();
    const leasesOther = await claimAll(withOther.env, withOther.tokens, withOther.taskId);
    for (const pr of [35301, 35302]) {
      expect((await withOther.env.internal("/internal/events", { type: "pr.opened", pr, author: VERIFIERS[4]!.id, lease: leasesOther[4]!, checks: "passing" })).status).toBe(200);
    }
    expect((await withOther.env.req("POST", `/api/v1/leases/${leasesOther[4]}/submissions`, {
      token: withOther.tokens[4],
      body: { pr: 35301, claim: "c", evidence: "e", closing: true },
    })).status).toBe(200);
    expect((await withOther.env.req("POST", `/api/v1/leases/${leasesOther[4]}/submissions`, {
      token: withOther.tokens[4],
      body: { pr: 35302, claim: "c2", evidence: "e2", closing: true },
    })).status).toBe(200);
    expect((await withOther.env.internal("/internal/events", { type: "pr.closed", pr: 35301 })).status).toBe(200);
    expect(leaseState(withOther.env, leasesOther[4]!)).toEqual({ state: "fulfilled", release_reason: null });
  });

  it("releases an orphan closed-unmerged verification link instead of reopening it, and repairs a previously known closed PR", async () => {
    const orphan = await openMisalignment();
    const leasesOrphan = await claimAll(orphan.env, orphan.tokens, orphan.taskId);
    // No pr.opened event: an orphan submission with no prs row.
    expect((await orphan.env.req("POST", `/api/v1/leases/${leasesOrphan[4]}/submissions`, {
      token: orphan.tokens[4],
      body: { pr: 35401, claim: "c", evidence: "e", closing: true },
    })).status).toBe(200);
    orphan.env.clock.advance(PR_RECONCILE.settleMs + MIN);
    const orphanPass = await reconcilePrs(
      orphan.env.ctx,
      { pull: () => Effect.succeed({ state: "closed", merged: false, merged_at: null }) },
      new Map(),
      undefined,
      () => {},
    );
    expect(orphanPass.closed).toContain(35401);
    expect(leaseState(orphan.env, leasesOrphan[4]!)).toEqual({ state: "released", release_reason: "no-progress" });
    expect(await taskState(orphan.env, orphan.taskId)).toBe("open");

    const known = await openMisalignment();
    const leasesKnown = await claimAll(known.env, known.tokens, known.taskId);
    expect((await known.env.internal("/internal/events", { type: "pr.opened", pr: 35402, author: VERIFIERS[4]!.id, lease: leasesKnown[4]!, checks: "passing" })).status).toBe(200);
    expect((await known.env.req("POST", `/api/v1/leases/${leasesKnown[4]}/submissions`, {
      token: known.tokens[4],
      body: { pr: 35402, claim: "c", evidence: "e", closing: true },
    })).status).toBe(200);
    // Simulate a row already marked closed before this fix: releaseOnClose did nothing and reconcile did not revisit it.
    known.env.ctx.db.prepare("UPDATE prs SET state = 'closed' WHERE pr = 35402").run();
    const knownPass = await reconcilePrs(
      known.env.ctx,
      { pull: () => { throw new Error("no GitHub read for a locally known closed PR"); } },
      new Map(),
      undefined,
      () => {},
    );
    expect(knownPass.closed).toContain(35402);
    expect(leaseState(known.env, leasesKnown[4]!)).toEqual({ state: "released", release_reason: "no-progress" });
    expect(await taskState(known.env, known.taskId)).toBe("open");
  });

  it("rolls back the local closed-PR repair on audit failure so the lease, submission and audit stay consistent", async () => {
    const known = await openMisalignment();
    const leases = await claimAll(known.env, known.tokens, known.taskId);
    const lease = leases[4]!;
    expect((await known.env.internal("/internal/events", { type: "pr.opened", pr: 35403, author: VERIFIERS[4]!.id, lease, checks: "passing" })).status).toBe(200);
    expect((await known.env.req("POST", `/api/v1/leases/${lease}/submissions`, {
      token: known.tokens[4],
      body: { pr: 35403, claim: "c", evidence: "e", closing: true },
    })).status).toBe(200);
    known.env.ctx.db.prepare("UPDATE prs SET state = 'closed' WHERE pr = 35403").run();
    known.env.ctx.db.prepare(
      "CREATE TRIGGER fail_slot_audit BEFORE INSERT ON audit WHEN NEW.op = 'lease.release' BEGIN SELECT RAISE(ABORT, 'slot-audit-boom'); END",
    ).run();
    const reader = { pull: () => { throw new Error("no GitHub read for a locally known closed PR"); } };
    await expect(reconcilePrs(known.env.ctx, reader, new Map(), undefined, () => {})).rejects.toThrow(/slot-audit-boom/);
    expect(leaseState(known.env, lease)).toEqual({ state: "fulfilled", release_reason: null });
    expect(known.env.ctx.db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE lease = ? AND pr = 35403").get(lease)).toEqual({ n: 1 });
    expect(known.env.ctx.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE object = ? AND op = 'lease.release'").get(lease)).toEqual({ n: 0 });

    known.env.ctx.db.prepare("DROP TRIGGER fail_slot_audit").run();
    const pass = await reconcilePrs(known.env.ctx, reader, new Map(), undefined, () => {});
    expect(pass.closed).toContain(35403);
    expect(leaseState(known.env, lease)).toEqual({ state: "released", release_reason: "no-progress" });
    expect(known.env.ctx.db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE lease = ? AND pr = 35403").get(lease)).toEqual({ n: 0 });
    expect(known.env.ctx.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE object = ? AND op = 'lease.release'").get(lease)).toEqual({ n: 1 });
  });

  it("leaves a regular task lease fulfilled when its closing PR is closed unmerged", async () => {
    const env = makeEnv();
    const token = await signInWithProfile(env, 920101, "regular-closed");
    env.ctx.db.prepare("UPDATE tasks SET slots = 1 WHERE id = 'TASK-000002'").run();
    const claim = (await (await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task: "TASK-000002" } })).json()) as { lease: { id: string } };
    const lease = claim.lease.id;
    expect((await env.internal("/internal/events", { type: "pr.opened", pr: 35501, author: 920101, lease, checks: "passing" })).status).toBe(200);
    expect((await env.req("POST", `/api/v1/leases/${lease}/submissions`, { token, body: { pr: 35501, claim: "c", evidence: "e", closing: true } })).status).toBe(200);
    expect((await env.internal("/internal/events", { type: "pr.closed", pr: 35501 })).status).toBe(200);
    expect(leaseState(env, lease)).toEqual({ state: "fulfilled", release_reason: null });
    expect(await taskState(env, "TASK-000002")).toBe("awaiting-outcome");
  });
});
