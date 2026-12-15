// ADR 0033: follow-up questions become tasks for others on import; the asker cannot claim them; asker credit.
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { autoTaskFollowUps, DEFAULT_FOLLOW_UP_POLICY, deriveFollowUps, followUpPolicy, followUpViews, isEnvelope, loadPolicy, loadRepo, type DerivedLead, type Policy, type RepoContent } from "@shrincs/checker";
import { all, get, run } from "../src/db.ts";
import { eligibleFor, peekFirstTask } from "../src/leases.ts";
import { callTool } from "../src/mcp/tools.ts";
import { personRow } from "../src/people.ts";
import { importRepo, taskDisplayTitle, taskRow } from "../src/tasks.ts";
import { AGENT, POLICY, REAL_ROOT, makeEnv } from "./helpers.ts";

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");
const ASKER = 9000002; // sole author of FND-000004 in the fixture
function autoTaskOn(): Policy {
  const p = structuredClone(POLICY) as Policy;
  ((p.rates as Record<string, unknown>).follow_ups as Record<string, unknown>).auto_task = true;
  return p;
}

/** A fulfilled lease on `task` held by `holder`: the provenance follow-up credit requires (settle.ts followUpCredit). */
function insertLease(db: Parameters<typeof run>[0], id: string, task: string, holder: number): void {
  const at = "2026-12-10T12:00:00.000Z";
  run(db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
    VALUES (?, ?, 1, ?, 'lead-research', '{}', ?, ?, ?, ?, 'fulfilled', ?)`, id, task, holder, at, at, at, at, at);
}

function withFollowUp(repo: RepoContent, question: string): RepoContent {
  const findings = repo.findings.map((b) => {
    if (b.finding.data.id !== "FND-000004") return b;
    const data = { ...b.finding.data, follow_ups: [{ title: "Counter rollback after restore", question, why: "Reuse leaks the key.", targets: [] }] };
    return { ...b, finding: { ...b.finding, data } };
  });
  return { ...repo, findings } as RepoContent;
}

describe("follow-up auto tasks (ADR 0033)", () => {
  it("keeps contributor titles in envelopes and uses stable IDs for new and historical task views", async () => {
    const env = makeEnv({ root: CONTENT, policy: autoTaskOn() });
    const marker = "CONTRIBUTOR_TITLE_SENTINEL";
    const base = withFollowUp(loadRepo(CONTENT), "Can a restored signer reuse a stateful counter?");
    const repo = {
      ...base,
      findings: base.findings.map((b) => b.finding.data.id === "FND-000004"
        ? { ...b, finding: { ...b.finding, data: { ...b.finding.data, follow_ups: [
          { title: `${marker} first`, question: "Can a restored signer reuse a stateful counter?", why: "Check signing state.", targets: [] },
          { title: `${marker} second`, question: "Does a duplicate wallet backup carry state?", why: "Check backup contents.", targets: [] },
        ] } } }
        : b),
    } as RepoContent;
    importRepo(env.ctx, "r1", "system:import", repo);
    const rows = all<{ id: string; subject: string; title: string }>(env.ctx.db,
      "SELECT id, subject, title FROM tasks WHERE synthetic = 1 AND subject LIKE 'LEAD-auto-FND-000004-%' ORDER BY subject");
    expect(rows.map((r) => r.title)).toEqual(rows.map((r) => `Follow-up: ${r.subject}`));
    expect(rows.map((r) => r.subject)).toEqual(["LEAD-auto-FND-000004-1", "LEAD-auto-FND-000004-2"]);
    const lead = followUpViews(deriveFollowUps(repo)).find((r) => r.id === rows[0]!.subject);
    expect(isEnvelope(lead?.title)).toBe(true);
    expect(lead?.title.content).toContain(marker);

    // Existing rows are not rewritten by import; projections must protect them immediately.
    env.ctx.db.prepare("UPDATE tasks SET title = ? WHERE id = ?").run(`Follow-up: ${marker} first`, rows[0]!.id);
    importRepo(env.ctx, "r2", "system:import", repo);
    expect(taskRow(env.ctx, rows[0]!.id)?.title).toContain(marker);
    const labels = rows.map((r) => `Follow-up: ${r.subject}`);
    const listed = (await (await env.req("GET", "/api/v1/tasks")).json()) as { tasks: { id: string; title: string }[] };
    expect(rows.map((r) => listed.tasks.find((t) => t.id === r.id)?.title)).toEqual(labels);
    expect(((await (await env.req("GET", `/api/v1/tasks/${rows[0]!.id}`)).json()) as { title: string }).title).toBe(labels[0]);
    const mcp = JSON.parse(callTool(env.ctx, "list_tasks", { state: "any" })) as { tasks: { id: string; title: string }[] };
    expect(rows.map((r) => mcp.tasks.find((t) => t.id === r.id)?.title)).toEqual(labels);

    env.ctx.db.prepare("UPDATE tasks SET base_state = 'done' WHERE id NOT IN (?, ?)").run(rows[0]!.id, rows[1]!.id);
    env.ctx.db.prepare("UPDATE tasks SET available_at = '2000-01-01T00:00:00Z' WHERE id IN (?, ?)").run(rows[0]!.id, rows[1]!.id);
    const token = await env.signIn(9000099, "other-researcher");
    expect(peekFirstTask(env.ctx, personRow(env.ctx, 9000099)!)?.title).toBe(labels[0]);
    const claimBody = { agent: AGENT, task: rows[0]!.id };
    const claimKey = "legacy-follow-up-claim";
    const packet = (await (await env.req("POST", "/api/v1/leases/claim", {
      token, body: claimBody, key: claimKey,
    })).json()) as { task?: { title: string } };
    expect(packet.task?.title).toBe(labels[0]);
    expect(taskDisplayTitle({ ...taskRow(env.ctx, rows[0]!.id)!, synthetic: 0 })).toContain(marker);

    // A retry can replay a work packet saved before this fix, even after the stored task is masked.
    const replayOldPacket = async (path: string, key: string, body: Record<string, unknown>, label: string) => {
      const prior = get<{ body: string }>(env.ctx.db, "SELECT body FROM idempotency WHERE key = ?", key)!;
      const legacy = JSON.parse(prior.body) as { task: { title: string }; lease: { id: string } };
      legacy.task.title = `Follow-up: ${marker}`;
      run(env.ctx.db, "UPDATE idempotency SET body = ? WHERE key = ?", JSON.stringify(legacy), key);
      const count = get<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM leases")!.n;
      const response = await env.req("POST", path, { token, body, key });
      expect(response.headers.get("idempotent-replayed")).toBe("true");
      expect(await response.json()).toEqual({ ...legacy, task: { ...legacy.task, title: label } });
      expect(get<{ n: number }>(env.ctx.db, "SELECT COUNT(*) AS n FROM leases")!.n).toBe(count);
    };
    await replayOldPacket("/api/v1/leases/claim", claimKey, claimBody, labels[0]!);
    const nextBody = { agent: AGENT };
    const nextKey = "legacy-follow-up-next";
    const nextPacket = (await (await env.req("POST", "/api/v1/leases/next", { token, body: nextBody, key: nextKey })).json()) as { task?: { title: string } };
    expect(nextPacket.task?.title).toBe(labels[1]);
    await replayOldPacket("/api/v1/leases/next", nextKey, nextBody, labels[1]!);

    importRepo(env.ctx, "r3", "system:import", loadRepo(CONTENT));
    expect(taskRow(env.ctx, rows[0]!.id)?.title).toContain(marker);
    expect(JSON.parse(callTool(env.ctx, "list_tasks", { state: "any" })).tasks.find((t: { id: string }) => t.id === rows[0]!.id).title).toBe(labels[0]);
  });

  it("creates one open lead-research task per follow-up when auto_task is on, idempotently, that the asker cannot claim", () => {
    const env = makeEnv({ root: CONTENT, policy: autoTaskOn() });
    const repo = withFollowUp(loadRepo(CONTENT), "Can a restored signer reuse a stateful counter?");
    importRepo(env.ctx, "r1", "system:import", repo);
    const rows = all<{ id: string; subject: string; subject_authors: string; base_state: string; min_tier: string }>(env.ctx.db,
      "SELECT id, subject, subject_authors, base_state, min_tier FROM tasks WHERE synthetic = 1 AND kind = 'lead-research' AND subject LIKE 'LEAD-auto-FND-000004-%'");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.subject).toBe("LEAD-auto-FND-000004-1");
    expect(JSON.parse(rows[0]!.subject_authors)).toEqual([ASKER]);
    expect(rows[0]!.base_state).toBe("open");
    expect(rows[0]!.min_tier).toBe("T1");
    importRepo(env.ctx, "r2", "system:import", repo);
    expect(all(env.ctx.db, "SELECT id FROM tasks WHERE synthetic = 1 AND kind = 'lead-research' AND subject LIKE 'LEAD-auto-FND-000004-%'")).toHaveLength(1);

    const t = taskRow(env.ctx, rows[0]!.id)!;
    const cap = { tracks: [], tools: [] };
    const person = (id: number) => ({ id, login: `u${id}`, tier: "T1", tier_inputs: "{}", capability: "{}" }) as never;
    expect(eligibleFor(env.ctx, person(ASKER), t, cap, { probation: false, conflicted: false })).toEqual({ ok: false, reason: "independence:own-question" });
    expect(eligibleFor(env.ctx, person(9000099), t, cap, { probation: false, conflicted: false }).reason).not.toBe("independence:own-question");

    // Removing the follow-up closes its open task.
    importRepo(env.ctx, "r3", "system:import", loadRepo(CONTENT));
    expect(get<{ base_state: string }>(env.ctx.db, "SELECT base_state FROM tasks WHERE id = ?", rows[0]!.id)?.base_state).toBe("done");
  });

  it("pausing follow-up auto_task closes synthetic follow-up tasks, and re-enabling it (rates-13) reopens unanswered ones", () => {
    expect(followUpPolicy(loadPolicy(REAL_ROOT)).auto_task).toBe(true);
    const env = makeEnv({ root: CONTENT, policy: autoTaskOn() });
    const repo = withFollowUp(loadRepo(CONTENT), "Can a restored signer reuse a stateful counter?");
    importRepo(env.ctx, "r1", "system:import", repo);
    const id = get<{ id: string }>(env.ctx.db, "SELECT id FROM tasks WHERE synthetic = 1 AND subject = 'LEAD-auto-FND-000004-1'")!.id;
    expect(taskRow(env.ctx, id)?.base_state).toBe("open");
    env.ctx.policy = POLICY; // shared test policy keeps auto_task false
    importRepo(env.ctx, "r2", "system:import", repo);
    expect(taskRow(env.ctx, id)?.base_state).toBe("done");
    env.ctx.policy = autoTaskOn();
    importRepo(env.ctx, "r3", "system:import", repo);
    expect(taskRow(env.ctx, id)?.base_state).toBe("open");
  });

  it("credits the asker when someone else's accepted finding came from the follow-up task; not an accepted output", () => {
    const env = makeEnv({ root: CONTENT, policy: autoTaskOn() });
    const base = withFollowUp(loadRepo(CONTENT), "Can a restored signer reuse a stateful counter?");
    importRepo(env.ctx, "r1", "system:import", base);
    const task = get<{ id: string }>(env.ctx.db, "SELECT id FROM tasks WHERE synthetic = 1 AND subject = 'LEAD-auto-FND-000004-1'")!.id;
    // FND-000001 (accepted in the fixture, authors 9000005 and 9000007) was written under the follow-up task, on a
    // lease its author held for that task.
    insertLease(env.ctx.db, "LSE-900001", task, 9000005);
    const repo = { ...base, findings: base.findings.map((b) => b.finding.data.id === "FND-000001" ? { ...b, finding: { ...b.finding, data: { ...b.finding.data, task, lease: "LSE-900001" } } } : b) } as RepoContent;
    importRepo(env.ctx, "r2", "system:import", repo);
    const credit = all<{ person: number; centipoints: number; subject: string }>(env.ctx.db, "SELECT person, centipoints, subject FROM ledger WHERE event = 'follow-up-credit'");
    expect(credit).toEqual([{ person: ASKER, centipoints: 100, subject: "FND-000001" }]);
    expect(importRepo(env.ctx, "r3", "system:import", repo).ledger_posted).toBe(0);
  });
});

describe("autoTaskFollowUps (ADR 0033)", () => {
  const lead = (id: string, question: string, created = "2026-12-11", who = 1, state: DerivedLead["state"] = "proposed") =>
    ({ id, question, title: id, created, credited: [who], state }) as DerivedLead;
  it("dedupes by normalised question, skips promoted ones, and rate-limits per asker per day", () => {
    const p = { ...DEFAULT_FOLLOW_UP_POLICY, auto_tasks_per_person_per_day: 2 };
    const out = autoTaskFollowUps([
      lead("a", "Does X hold?"), lead("b", "does  x hold"), lead("c", "Is Y bounded?", "2026-12-11", 1, "open"),
      lead("d", "Q1?"), lead("e", "Q2?"), lead("f", "Q3?", "2026-12-12"), lead("g", "Q4?", "2026-12-11", 2),
    ], p);
    expect(out.map((d) => d.id)).toEqual(["a", "d", "f", "g"]);
    expect(autoTaskFollowUps([lead("a", "x")], { ...p, auto_task: false })).toEqual([]);
  });
});
