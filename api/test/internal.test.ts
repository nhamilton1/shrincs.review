// /api/v1/queue, /internal/approvals/involvement, /internal/leases/reassignable, and pr.closed lease_release.
import { describe, expect, it } from "vitest";
import { allAudit } from "../src/audit.ts";
import { findingContentHash } from "../src/autoreview.ts";
import type { Designation, Policy } from "@shrincs/checker";
import { AGENT, LEGACY_POLICY, POLICY, makeEnv, type TestEnv } from "./helpers.ts";

async function contributor(env: TestEnv, id: number, login: string): Promise<string> {
  const t = await env.signIn(id, login);
  await env.req("PUT", "/api/v1/me/profile", { token: t, body: { capability: { tracks: ["cryptography"], tools: [] } } });
  return t;
}

async function claimUnsolicited(env: TestEnv, token: string): Promise<string> {
  const r = (await (await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task: "unsolicited-finding" } })).json()) as { lease: { id: string } };
  return r.lease.id;
}

describe("GET /api/v1/queue", () => {
  it("is public, cached JSON with open slots per kind and active leases", async () => {
    const env = makeEnv();
    const r = await env.req("GET", "/api/v1/queue");
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("public, max-age=15");
    const q = (await r.json()) as { generated_at: string; mode: string; open_tasks: number; open_slots: number; active_leases: number; kinds: { kind: string; open_slots: number; open_tasks: number; unbounded_tasks: number }[] };
    expect(q.mode).toBe("normal");
    expect(q.open_tasks).toBeGreaterThan(0);
    expect(q.open_tasks).toBe(q.kinds.reduce((s, k) => s + k.open_tasks, 0));
    expect(q.kinds.map((k) => k.kind)).toEqual([...q.kinds.map((k) => k.kind)].sort());
    expect(q.active_leases).toBe(0);
    const t = await contributor(env, 501, "q1");
    await claimUnsolicited(env, t);
    // Cached for 15 s, then fresh.
    expect(((await (await env.req("GET", "/api/v1/queue")).json()) as { active_leases: number }).active_leases).toBe(0);
    env.clock.advance(16_000);
    expect(((await (await env.req("GET", "/api/v1/queue")).json()) as { active_leases: number }).active_leases).toBe(1);
  });
});

describe("POST /internal/approvals/involvement", () => {
  it("requires HMAC and validates input", async () => {
    const env = makeEnv();
    expect((await env.app.request("/internal/approvals/involvement", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await env.internal("/internal/approvals/involvement", { pr: 1, author: 2 })).status).toBe(400);
    expect((await env.internal("/internal/approvals/involvement", { pr: 1, author: 2, approvers: Array.from({ length: 51 }, (_, i) => i + 1) })).status).toBe(400);
  });

  it("reports tier and involvement (author, co-author, lease holder, review ring, cluster; no employer rule, ADR 0019)", async () => {
    const env = makeEnv();
    const author = await contributor(env, 601, "author");
    await contributor(env, 602, "colleague");
    await contributor(env, 603, "independent");
    await contributor(env, 604, "coauthor");
    await contributor(env, 605, "ringer");
    await contributor(env, 606, "clustered");
    const lease = await claimUnsolicited(env, author);
    await env.internal("/internal/events", { type: "pr.opened", pr: 77, author: 601, lease });
    env.ctx.db.prepare("UPDATE people SET tier = 'T3' WHERE id IN (602, 603, 605)").run();
    const at = env.clock.now().toISOString();
    for (const s of ["FND-000101", "FND-000102"]) env.ctx.db.prepare("INSERT INTO review_history (reviewer, author, subject, at, source) VALUES (605, 601, ?, ?, 'test')").run(s, at);
    env.ctx.db.prepare("INSERT INTO controls (scope, value, reason, by, at) VALUES ('cluster:c1', ?, 'test', 'u1', ?)").run(JSON.stringify({ members: [601, 606] }), at);

    const r = await env.internal("/internal/approvals/involvement", { pr: 77, author: 601, co_authors: [604], approvers: [601, 602, 603, 604, 605, 606, 999] });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { authors: number[]; approvers: { user_id: number; tier: string; known: boolean; involved: boolean; reasons: string[] }[] };
    expect(body.authors).toEqual([601, 604]);
    const by = new Map(body.approvers.map((a) => [a.user_id, a]));
    expect(by.get(601)?.reasons).toEqual(expect.arrayContaining(["author", "lease-holder"]));
    expect(by.get(602)).toMatchObject({ tier: "T3", involved: false, reasons: [] });
    expect(by.get(603)).toMatchObject({ tier: "T3", involved: false, reasons: [] });
    expect(by.get(604)).toMatchObject({ involved: true, reasons: ["author"] });
    // ADR 0032 decision 1: with the per-author cap off (launch policy) the ring reason is information only.
    expect(by.get(605)).toMatchObject({ tier: "T3", involved: false, reasons: ["reviewed-author-twice-in-30d"] });
    expect(by.get(606)).toMatchObject({ involved: true, reasons: ["flagged-cluster"] });
    expect(by.get(999)).toMatchObject({ known: false, tier: "T0", involved: false });
    // Read-only: the same delivery may be retried.
    const again = await env.internal("/internal/approvals/involvement", { pr: 77, author: 601, approvers: [603] }, { delivery: "fixed-1" });
    const again2 = await env.internal("/internal/approvals/involvement", { pr: 77, author: 601, approvers: [603] }, { delivery: "fixed-1" });
    expect([again.status, again2.status]).toEqual([200, 200]);
  });
});

describe("reviewed-author-twice-in-30d follows the per-author cap (ADR 0032)", () => {
  const AUTHOR = 611, REVIEWER = 612;
  /** A PR by AUTHOR; REVIEWER reviewed `subjects` distinct subjects by AUTHOR in the last 30 days (`daysAgo` days back). */
  async function setup(policy: Policy | undefined, subjects: number, daysAgo = 0): Promise<TestEnv> {
    const env = makeEnv(policy ? { policy } : {});
    await contributor(env, AUTHOR, "ring-author");
    await contributor(env, REVIEWER, "ring-reviewer");
    const at = new Date(env.clock.now().getTime() - daysAgo * 86_400_000).toISOString();
    for (let i = 0; i < subjects; i++) env.ctx.db.prepare("INSERT INTO review_history (reviewer, author, subject, at, source) VALUES (?, ?, ?, ?, 'test')").run(REVIEWER, AUTHOR, `FND-00020${i}`, at);
    return env;
  }
  async function involvement(env: TestEnv, approvers = [REVIEWER]): Promise<Map<number, { involved: boolean; reasons: string[]; maintainer: boolean }>> {
    const r = await env.internal("/internal/approvals/involvement", { pr: 88, author: AUTHOR, approvers });
    expect(r.status).toBe(200);
    return new Map(((await r.json()) as { approvers: { user_id: number; involved: boolean; reasons: string[]; maintainer: boolean }[] }).approvers.map((a) => [a.user_id, a]));
  }
  const withCap = (cap: number): Policy => {
    const p = structuredClone(POLICY) as Policy & { quorum: Record<string, unknown> };
    p.quorum.independence = { reviewed_author_per_30d: cap };
    return p;
  };

  it("cap off (the launch policy): the reason is still reported and the approver is not involved", async () => {
    expect((POLICY.quorum as unknown as { independence: { reviewed_author_per_30d: number } }).independence.reviewed_author_per_30d).toBe(0);
    const env = await setup(undefined, 5);
    expect((await involvement(env)).get(REVIEWER)).toMatchObject({ involved: false, reasons: ["reviewed-author-twice-in-30d"] });
  });

  it("cap off: a maintainer who reviewed another maintainer's work counts as uninvolved on that maintainer's PR", async () => {
    const env = makeEnv();
    const owner = env.ctx.governance.maintainers[0]!.id as number, other = 613;
    env.ctx.governance.maintainers.push({ ...env.ctx.governance.maintainers[0]!, id: other, login: "maint-b" });
    await env.signIn(owner, "maint-a");
    await env.signIn(other, "maint-b");
    const at = env.clock.now().toISOString();
    for (const s of ["CON-a", "CON-b", "CON-c"]) env.ctx.db.prepare("INSERT INTO review_history (reviewer, author, subject, at, source) VALUES (?, ?, ?, ?, 'test')").run(other, owner, s, at);
    const r = await env.internal("/internal/approvals/involvement", { pr: 89, author: owner, approvers: [owner, other] });
    const by = new Map(((await r.json()) as { approvers: { user_id: number; involved: boolean; reasons: string[]; maintainer: boolean }[] }).approvers.map((a) => [a.user_id, a]));
    expect(by.get(other)).toMatchObject({ maintainer: true, involved: false, reasons: ["reviewed-author-twice-in-30d"] });
    expect(by.get(owner)).toMatchObject({ maintainer: true, involved: true, reasons: expect.arrayContaining(["author"]) }); // the author never counts
  });

  it("cap off: every other reason still makes the approver involved, alone or beside the ring reason", async () => {
    const env = await setup(undefined, 2);
    const at = env.clock.now().toISOString();
    // Suspended.
    env.ctx.db.prepare("UPDATE people SET suspended_reason = 'test' WHERE id = ?").run(REVIEWER);
    expect((await involvement(env)).get(REVIEWER)).toMatchObject({ involved: true, reasons: expect.arrayContaining(["suspended", "reviewed-author-twice-in-30d"]) });
    env.ctx.db.prepare("UPDATE people SET suspended_reason = NULL WHERE id = ?").run(REVIEWER);
    // Flagged cluster with the author.
    env.ctx.db.prepare("INSERT INTO controls (scope, value, reason, by, at) VALUES ('cluster:c9', ?, 'test', 'u1', ?)").run(JSON.stringify({ members: [AUTHOR, REVIEWER] }), at);
    expect((await involvement(env)).get(REVIEWER)).toMatchObject({ involved: true, reasons: expect.arrayContaining(["flagged-cluster", "reviewed-author-twice-in-30d"]) });
    env.ctx.db.prepare("DELETE FROM controls WHERE scope = 'cluster:c9'").run();
    // Conflicts register (governance/conflicts.yaml, which also covers implementers of the subject, ADR 0025).
    env.ctx.governance.conflicts.push({ id: REVIEWER, login: "ring-reviewer", reason: "test" } as never);
    expect((await involvement(env)).get(REVIEWER)).toMatchObject({ involved: true, reasons: expect.arrayContaining(["conflicts-register"]) });
    env.ctx.governance.conflicts.pop();
    // Holder of a lease linked to the PR.
    // A branch name alone no longer ties another holder's lease to the PR (it is anyone's to choose), so link it
    // the way a submission does.
    const lease = await claimUnsolicited(env, await contributor(env, REVIEWER, "ring-reviewer"));
    await env.internal("/internal/events", { type: "pr.opened", pr: 88, author: AUTHOR, lease });
    env.ctx.db.prepare("INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, at, closing) VALUES (?, 88, 'u', 'h', ?, ?, 0)").run(lease, at, at);
    expect((await involvement(env)).get(REVIEWER)).toMatchObject({ involved: true, reasons: expect.arrayContaining(["lease-holder"]) });
    // The author.
    expect((await involvement(env, [AUTHOR])).get(AUTHOR)).toMatchObject({ involved: true, reasons: expect.arrayContaining(["author"]) });
  });

  it("cap on: an approver at or over the cap is involved; below it the reason is information", async () => {
    expect((await involvement(await setup(LEGACY_POLICY, 2))).get(REVIEWER)).toMatchObject({ involved: true, reasons: ["reviewed-author-twice-in-30d"] });
    expect((await involvement(await setup(withCap(3), 2))).get(REVIEWER)).toMatchObject({ involved: false, reasons: ["reviewed-author-twice-in-30d"] });
    expect((await involvement(await setup(withCap(3), 3))).get(REVIEWER)).toMatchObject({ involved: true, reasons: ["reviewed-author-twice-in-30d"] });
    // One subject is below the reporting threshold; reviews older than 30 days do not count.
    expect((await involvement(await setup(LEGACY_POLICY, 1))).get(REVIEWER)).toMatchObject({ involved: false, reasons: [] });
    expect((await involvement(await setup(LEGACY_POLICY, 4, 31))).get(REVIEWER)).toMatchObject({ involved: false, reasons: [] });
  });
});

describe("pr.closed with lease_release", () => {
  it("releases the linked lease with the sweeper's reason code, idempotently", async () => {
    const env = makeEnv();
    const t = await contributor(env, 701, "stale1");
    const lease = await claimUnsolicited(env, t);
    await env.internal("/internal/events", { type: "pr.opened", pr: 88, author: 701, lease });
    const bad = await env.internal("/internal/events", { type: "pr.closed", pr: 88, reason: "stale", lease_release: "bogus" });
    expect(bad.status).toBe(400);
    const r = (await (await env.internal("/internal/events", { type: "pr.closed", pr: 88, reason: "stale", lease, lease_release: "time-exhausted" })).json()) as { result: { lease_release: { released: boolean; release_reason: string } } };
    expect(r.result.lease_release).toMatchObject({ released: true, release_reason: "time-exhausted", close_reason: "stale" });
    const l = (await (await env.req("GET", `/api/v1/leases/${lease}`)).json()) as { state: string; release_reason: string };
    expect(l).toMatchObject({ state: "released", release_reason: "time-exhausted" });
    const audit = allAudit(env.ctx.db).filter((e) => e.op === "lease.release" && e.object === lease);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: "internal:webhook", reason: "time-exhausted" });
    const again = (await (await env.internal("/internal/events", { type: "pr.closed", pr: 88, reason: "stale", lease_release: "time-exhausted" })).json()) as { result: { lease_release: { released: boolean } } };
    expect(again.result.lease_release.released).toBe(false);
  });

  it("finds the lease from the PR when the event omits it; plain closes do not release", async () => {
    const env = makeEnv();
    const t = await contributor(env, 702, "stale2");
    const lease = await claimUnsolicited(env, t);
    await env.internal("/internal/events", { type: "pr.opened", pr: 89, author: 702, lease });
    await env.internal("/internal/events", { type: "pr.closed", pr: 89 });
    expect(((await (await env.req("GET", `/api/v1/leases/${lease}`)).json()) as { state: string }).state).toBe("active");
    env.clock.advance(16_000);
    await env.internal("/internal/events", { type: "pr.closed", pr: 89, reason: "stale", lease_release: "time-exhausted" });
    expect(((await (await env.req("GET", `/api/v1/leases/${lease}`)).json()) as { state: string }).state).toBe("released");
  });
});

describe("GET /internal/leases/reassignable", () => {
  it("pages expired/released leases that are not yet reassigned", async () => {
    const env = makeEnv();
    expect((await env.app.request("/internal/leases/reassignable")).status).toBe(401);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const t = await contributor(env, 800 + i, `r${i}`);
      const id = await claimUnsolicited(env, t);
      ids.push(id);
      await env.req("POST", `/api/v1/leases/${id}/release`, { token: t, body: { reason: "blocked-tool" } });
    }
    const t4 = await contributor(env, 810, "active1");
    const active = await claimUnsolicited(env, t4);
    const p1 = (await (await env.internal("/internal/leases/reassignable?limit=2", undefined, { method: "GET" })).json()) as { leases: { id: string; state: string; release_reason: string; reassigned: boolean }[]; next_after: string | null };
    expect(p1.leases.map((l) => l.id)).toEqual(ids.slice(0, 2));
    expect(p1.leases[0]).toMatchObject({ state: "released", release_reason: "blocked-tool", reassigned: false });
    expect(p1.next_after).toBe(ids[1]);
    const p2 = (await (await env.internal(`/internal/leases/reassignable?limit=2&after=${p1.next_after}`, undefined, { method: "GET" })).json()) as { leases: { id: string }[]; next_after: string | null };
    expect(p2.leases.map((l) => l.id)).toEqual([ids[2]]);
    expect(p2.next_after).toBeNull();
    expect([...p1.leases, ...p2.leases].map((l) => l.id)).not.toContain(active);
    expect((await env.internal("/internal/leases/reassignable?limit=501", undefined, { method: "GET" })).status).toBe(400);
    // After a reassign the lease drops out.
    env.ctx.db.prepare("UPDATE leases SET reassigned_at = ? WHERE id = ?").run(env.clock.now().toISOString(), ids[0]!);
    const p3 = (await (await env.internal("/internal/leases/reassignable", undefined, { method: "GET" })).json()) as { leases: { id: string }[] };
    expect(p3.leases.map((l) => l.id)).toEqual(ids.slice(1));
  });
});

describe("GET /internal/ids/held (issue #36053)", () => {
  it("requires HMAC, validates holder, and returns all IDs reserved to the person", async () => {
    const env = makeEnv();
    expect((await env.app.request("/internal/ids/held?holder=901")).status).toBe(401);
    expect((await env.internal("/internal/ids/held", undefined, { method: "GET" })).status).toBe(400);
    expect((await env.internal("/internal/ids/held?holder=abc", undefined, { method: "GET" })).status).toBe(400);
    expect((await env.internal("/internal/ids/held?holder=0", undefined, { method: "GET" })).status).toBe(400);

    const t1 = await contributor(env, 901, "reserver1");
    const t2 = await contributor(env, 902, "reserver2");

    const empty = (await (await env.internal("/internal/ids/held?holder=901", undefined, { method: "GET" })).json()) as { holder: number; reserved_ids: string[] };
    expect(empty).toEqual({ holder: 901, reserved_ids: [] });

    const rTask = (await (await env.req("POST", "/api/v1/ids/reserve", { token: t1, body: { prefix: "TASK" } })).json()) as { ids: string[] };
    const rLead = (await (await env.req("POST", "/api/v1/ids/reserve", { token: t1, body: { prefix: "LEAD" } })).json()) as { ids: string[] };
    const rOther = (await (await env.req("POST", "/api/v1/ids/reserve", { token: t2, body: { prefix: "TASK" } })).json()) as { ids: string[] };

    const held1 = (await (await env.internal("/internal/ids/held?holder=901", undefined, { method: "GET" })).json()) as { holder: number; reserved_ids: string[] };
    expect(held1.holder).toBe(901);
    expect(held1.reserved_ids).toEqual([rLead.ids[0]!, rTask.ids[0]!].sort());
    expect(held1.reserved_ids).not.toContain(rOther.ids[0]!);
  });
});

describe("GET /internal/designations (issue #38534)", () => {
  it("requires HMAC, returns merged effective designations honoring finding_hash freshness, confirmation, execution caveats, and promoted misalignments", async () => {
    const env = makeEnv();
    expect((await env.app.request("/internal/designations")).status).toBe(401);

    const emptyRes = await env.internal("/internal/designations", undefined, { method: "GET" });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ designations: [] });

    const fndBundle = env.ctx.repo!.findings[0]!;
    const fndId = String(fndBundle.finding.data.id);
    const freshHash = findingContentHash(fndBundle);
    const now = env.clock.now().toISOString();

    const insertDesig = env.ctx.db.prepare(
      `INSERT INTO designations (object, kind, job, content_hash, verdict, severity, confidence, duplicate_of, citations, reasoning, model, cost_micros, effect, confirmed_by, confirmed_at, at, proof_related, prover_verified_by, prover_verified_at, prover_evidence, finding_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, 'test-model', 100, ?, ?, ?, ?, 0, NULL, NULL, NULL, ?)`,
    );

    // 1. Fresh finding designation (high severity -> rowNeedsConfirmation forces effect = 'provisional').
    insertDesig.run(fndId, "finding", "ARJ-1", "ch-1", "valid", "high", 0.9, null, "Verified finding.", "decides", null, null, now, freshHash);
    // 2. Execution deliverable with unverified-execution caveat -> provisional + unverified_execution: true.
    insertDesig.run("TVS-000001", "object", "ARJ-2", "ch-2", "valid", null, 0.95, null, "Unable to execute the test harness locally; vectors could not be verified.", "decides", null, null, now, null);
    // 3. Explicit designation on GRV-000101 (should override any promoted misalignment for the same GRV).
    insertDesig.run("GRV-000101", "object", "ARJ-3", "ch-3", "valid", null, 0.85, null, "Looks sound.", "decides", null, null, now, null);

    // 4. Promoted misalignment on GRV-000102 (included) and GRV-000101 (overridden by designations row), plus non-promoted GRV-000103 (excluded).
    const insertMis = env.ctx.db.prepare(
      `INSERT INTO misalignments (id, grv_id, mission_lease, proposer, title, proposal, task_id, state, created_at, decided_at, promoted_at)
       VALUES (?, ?, ?, 100, 't', 'p', ?, ?, ?, ?, ?)`,
    );
    insertMis.run("MIS-000101", "GRV-000101", "GML-1", "TASK-901", "promoted", now, now, "2026-12-12T00:00:00.000Z");
    insertMis.run("MIS-000102", "GRV-000102", "GML-2", "TASK-902", "promoted", now, now, "2026-12-12T01:00:00.000Z");
    insertMis.run("MIS-000103", "GRV-000103", "GML-3", "TASK-903", "open", now, null, null);

    const res = await env.internal("/internal/designations", undefined, { method: "GET" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { designations: Designation[] };
    const byId = new Map(body.designations.map((d) => [d.object, d]));

    expect(body.designations).toHaveLength(4);
    expect(byId.get(fndId)).toEqual({
      object: fndId,
      verdict: "valid",
      severity: "high",
      duplicate_of: null,
      effect: "provisional",
      confirmed: false,
      at: now,
      proof_related: false,
      prover_verified: false,
      confidence: 0.9,
      unverified_execution: false,
    });
    expect(byId.get("TVS-000001")).toMatchObject({
      object: "TVS-000001",
      verdict: "valid",
      effect: "provisional",
      unverified_execution: true,
    });
    // Explicit designations row wins over promoted misalignment for GRV-000101.
    expect(byId.get("GRV-000101")).toMatchObject({
      object: "GRV-000101",
      verdict: "valid",
      effect: "decides",
    });
    // Promoted misalignment without explicit designation is merged in.
    expect(byId.get("GRV-000102")).toEqual({
      object: "GRV-000102",
      verdict: "invalid",
      severity: null,
      duplicate_of: null,
      effect: "decides",
      confirmed: true,
      at: "2026-12-12T01:00:00.000Z",
      proof_related: false,
      prover_verified: false,
    });
    expect(byId.has("GRV-000103")).toBe(false);

    // 5. Stale finding_hash is filtered out (honors finding_hash freshness).
    env.ctx.db.prepare("UPDATE designations SET finding_hash = 'stale-hash' WHERE object = ?").run(fndId);
    const staleRes = await env.internal("/internal/designations", undefined, { method: "GET" });
    expect(staleRes.status).toBe(200);
    const staleBody = (await staleRes.json()) as { designations: Designation[] };
    expect(staleBody.designations.map((d) => d.object)).not.toContain(fndId);
  });
});
