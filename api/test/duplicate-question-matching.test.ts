// Duplicate-work screening uses only (1) strong explicit front-matter provenance for merged records and
// (2) exact question text (label/whitespace folded, operators/case preserved) with the same baseline and target set
// for task duplicates within one kind.
// Record prose/body never binds a task, record bodies stay lazy, and near-similar wording or shared symbols alone
// never retire or withhold work. Synthetic IDs only.
import { describe, expect, it } from "vitest";
import type { GraveyardFrontMatter, Policy, RecordFile, RepoContent } from "@shrincs/checker";
import { allAudit } from "../src/audit.ts";
import { isDirected } from "../src/leases.ts";
import { questionScopeKey, questionScopeOf, questionTextKey } from "../src/question-match.ts";
import { answerOf, importRepo, taskRow, type TaskRow } from "../src/tasks.ts";
import { AGENT, POLICY, makeEnv, type TestEnv } from "./helpers.ts";

const profile = { capability: { tracks: ["cryptography", "engineering", "general"], tools: ["python"] } };
const ASKER = 9_500_001;

function addTask(
  env: TestEnv,
  o: { id: string; title: string; baseline?: string; targets?: string[]; scope?: string; priority?: number; slots?: number },
): void {
  const nowIso = env.ctx.now().toISOString();
  env.ctx.db
    .prepare(
      `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority, points_basis, deliverable, base_state, synthetic, subject, subject_round, subject_authors, available_at, imported_at)
       VALUES (?, 'lead-research', ?, ?, 1, ?, ?, '[]', 'general', 'T1', '["none"]', ?, 0, ?, 'by-outcome', 'deliverable', 'open', 1, NULL, 1, ?, ?, ?)`,
    )
    .run(
      o.id,
      o.title,
      o.scope ?? "s",
      JSON.stringify(o.targets ?? ["SPC-a"]),
      o.baseline ?? "R4",
      o.slots ?? 1,
      o.priority ?? 80,
      JSON.stringify([ASKER]),
      nowIso,
      nowIso,
    );
}

function emptyQueue(env: TestEnv): void {
  env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id != 'unsolicited-finding'").run();
  env.ctx.db.prepare("INSERT INTO counters (prefix, next) VALUES ('LSE', 9500) ON CONFLICT(prefix) DO UPDATE SET next = 9500").run();
}

const grv = (
  n: number,
  o: {
    subject?: string;
    task?: string;
    lease?: string;
    title?: string;
    summary?: string;
    body?: string;
    authors?: number[];
  },
): RecordFile<GraveyardFrontMatter> => ({
  path: `graveyard/GRV-${String(n).padStart(6, "0")}.md`,
  body: o.body ?? "",
  data: {
    id: `GRV-${String(n).padStart(6, "0")}`,
    type: "graveyard",
    title: o.title ?? "Null result",
    summary: o.summary ?? "s",
    authors: o.authors ?? [ASKER + 99],
    agent: AGENT,
    created: "2026-12-15",
    updated: "2026-12-15",
    license: "MIT",
    baseline: "R4",
    subject: o.subject ?? "COD-libshrincs-full-theorems",
    reason_code: "other",
    what_was_tried: "w",
    where_it_broke: "w",
    ...(o.task ? { task: o.task } : {}),
    ...(o.lease ? { lease: o.lease } : {}),
  } as unknown as GraveyardFrontMatter,
});

function onMain(env: TestEnv, records: RecordFile<GraveyardFrontMatter>[]): void {
  const base = env.ctx.repo as RepoContent;
  importRepo(env.ctx, `import-${env.clock.now().toISOString()}`, "system:import", { ...base, graveyard: [...base.graveyard, ...records] });
  env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE synthetic = 0").run();
}

const row = (env: TestEnv, id: string) => taskRow(env.ctx, id) as TaskRow;

async function contributor(env: TestEnv, id: number): Promise<string> {
  const t = await env.signIn(id, `u${id}`);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: profile })).status).toBe(200);
  return t;
}

async function tryClaim(env: TestEnv, token: string, task: string) {
  env.clock.advance(11_000);
  const r = await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task } });
  return { status: r.status, ...((await r.json()) as Record<string, unknown>) };
}

describe("safe duplicate lead matching", () => {
  it("binds answers only from strong explicit front matter, never from summary/title/body prose, and leaves lazy bodies cold", () => {
    const env = makeEnv({ policy: { ...(structuredClone(POLICY) as Policy), dispatch: { ...POLICY.dispatch, answered_retire_after: 0 } } as Policy });
    emptyQueue(env);
    addTask(env, { id: "TASK-009701", title: "Does alpha_leaf verify the first envelope?" });
    addTask(env, { id: "TASK-009702", title: "Does bravo_leaf reject a repeated nonce?" });
    addTask(env, { id: "TASK-009703", title: "Does charlie_leaf cap the branch depth?" });
    addTask(env, { id: "TASK-009704", title: "Does delta_leaf check the final padding?" });
    addTask(env, { id: "TASK-009705", title: "Does echo_leaf preserve the domain tag?" });

    let bodyReads = 0;
    const explicitBody: RecordFile<GraveyardFrontMatter> = {
      ...grv(9703, { task: "TASK-009703", summary: "Answer to TASK-009701: misleading prose." }),
      get body() {
        bodyReads++;
        return "# Answer to TASK-009701\n";
      },
    };
    const records = [
      grv(9701, {
        summary: "Answer to TASK-009701: no.",
        title: "Answer to TASK-009701",
        body: "# Answer to TASK-009701\n\n**Question (TASK-009701):** does it?",
      }),
      grv(9702, { summary: "TASK-009702: still unanswered.", title: "TASK-009702: still unanswered" }),
      explicitBody,
      grv(9704, { subject: "TASK-009704", summary: "No issue." }),
      grv(9705, { task: "TASK-009705", summary: "Answer to TASK-009701: no." }),
    ];
    onMain(env, records);

    expect(bodyReads).toBe(0);
    expect(answerOf(env.ctx, row(env, "TASK-009701"))).toBeNull();
    expect(answerOf(env.ctx, row(env, "TASK-009702"))).toBeNull();
    expect(row(env, "TASK-009701").base_state).toBe("open");
    expect(row(env, "TASK-009702").base_state).toBe("open");
    expect(isDirected(env.ctx, row(env, "TASK-009701"))).toBe(true);
    expect(isDirected(env.ctx, row(env, "TASK-009702"))).toBe(true);

    expect(answerOf(env.ctx, row(env, "TASK-009703"))?.records).toEqual(["GRV-009703"]);
    expect(answerOf(env.ctx, row(env, "TASK-009704"))?.records).toEqual(["GRV-009704"]);
    expect(answerOf(env.ctx, row(env, "TASK-009705"))?.records).toEqual(["GRV-009705"]);
    expect(row(env, "TASK-009703").base_state).toBe("done");
    expect(row(env, "TASK-009704").base_state).toBe("done");
    expect(row(env, "TASK-009705").base_state).toBe("done");
    // The conflicting prose in GRV-009705 never bound TASK-009701 a second time.
    expect(allAudit(env.ctx.db).filter((e) => e.op === "task.answered").map((e) => e.object).sort()).toEqual([
      "TASK-009703",
      "TASK-009704",
      "TASK-009705",
    ]);
  });

  it("matches exact questions after label/whitespace folding and keeps baseline, target, case, operator and wording distinctions", async () => {
    const env = makeEnv({ policy: { ...(structuredClone(POLICY) as Policy), dispatch: { ...POLICY.dispatch, answered_retire_after: 0 } } as Policy });
    emptyQueue(env);
    // Three tokens, so a leading "Question:" label drops old token-Jaccard to 3/4 = 0.75 (< 0.8) and is missed today.
    const same = "Does FXMSS reject?";
    addTask(env, { id: "TASK-009711", title: `Question: ${same}`, baseline: "R4", targets: ["SPC-a", "COD-b"], scope: "Answer.", slots: 2, priority: 90 });
    addTask(env, { id: "TASK-009712", title: `  ${same}\t`, baseline: "R4", targets: ["COD-b", "SPC-a"], scope: "Answer.", priority: 85 });
    addTask(env, { id: "TASK-009713", title: same, baseline: "R3", targets: ["SPC-a", "COD-b"], scope: "Answer.", priority: 80 });
    addTask(env, { id: "TASK-009714", title: same, baseline: "R4", targets: ["SPC-a", "COD-c"], scope: "Answer.", priority: 75 });
    addTask(env, { id: "TASK-009715", title: "Does FXMSS allocate a copy?", baseline: "R4", targets: ["SPC-a", "COD-b"], scope: "Answer.", priority: 70 });
    addTask(env, { id: "TASK-009717", title: "Does fxmss reject?", baseline: "R4", targets: ["SPC-a", "COD-b"], scope: "Answer.", priority: 60 });
    addTask(env, { id: "TASK-009718", title: "Does FXMSS > limit?", baseline: "R4", targets: ["SPC-a", "COD-b"], scope: "Answer.", priority: 55 });
    addTask(env, { id: "TASK-009719", title: "Does FXMSS < limit?", baseline: "R4", targets: ["SPC-a", "COD-b"], scope: "Answer.", priority: 50 });

    const ids = [97_101, 97_102, 97_103, 97_104, 97_105, 97_106, 97_107, 97_108];
    const signIns: string[] = [];
    for (const id of ids) signIns.push(await contributor(env, id));
    const [a, b, c, d, e, f, g, h] = signIns as [string, string, string, string, string, string, string, string];
    expect((await tryClaim(env, a, "TASK-009711")).status).toBe(200);
    // Same question, baseline and target set after only label/whitespace folding: duplicate.
    expect(await tryClaim(env, b, "TASK-009712")).toMatchObject({
      status: 409,
      error: "slot-taken",
      reason: "duplicate-in-progress: TASK-009711",
    });
    // Different baseline, targets, case, operator or wording stay claimable.
    expect((await tryClaim(env, c, "TASK-009713")).status).toBe(200);
    expect((await tryClaim(env, d, "TASK-009714")).status).toBe(200);
    expect((await tryClaim(env, e, "TASK-009715")).status).toBe(200);
    expect((await tryClaim(env, f, "TASK-009717")).status).toBe(200);
    expect((await tryClaim(env, g, "TASK-009718")).status).toBe(200);
    expect((await tryClaim(env, h, "TASK-009719")).status).toBe(200);

    // Release the other scopes so retirement is tested rather than held-task protection.
    const releases = [["TASK-009713", c], ["TASK-009714", d], ["TASK-009715", e], ["TASK-009717", f], ["TASK-009718", g], ["TASK-009719", h]] as const;
    for (const [taskId, token] of releases) {
      const lease = (await env.ctx.db.prepare("SELECT id FROM leases WHERE task = ?").get(taskId)) as { id: string };
      env.clock.advance(60_000);
      expect((await env.req("POST", `/api/v1/leases/${lease.id}/release`, { token, body: { reason: "time-exhausted" } })).status).toBe(200);
    }
    onMain(env, [grv(9711, { subject: "TASK-009711", summary: "No issue." })]);

    expect(row(env, "TASK-009711").base_state).toBe("done");
    expect(row(env, "TASK-009712").base_state).toBe("done");
    const dupAudit = allAudit(env.ctx.db).find((e) => e.op === "task.state" && e.object === "TASK-009712");
    expect(dupAudit).toMatchObject({ reason: "answered-retired", data: { rule: "duplicate-answered", matched_id: "TASK-009711" } });
    for (const taskId of ["TASK-009713", "TASK-009714", "TASK-009715", "TASK-009717", "TASK-009718", "TASK-009719"]) {
      expect(row(env, taskId).base_state).toBe("open");
    }
  });

  it("questionTextKey preserves operators, punctuation and case, and questionScopeKey preserves baseline and targets", () => {
    expect(questionTextKey("Question: Does FXMSS reject?")).toBe("Does FXMSS reject?");
    expect(questionTextKey("ask:   Does\tFXMSS\nreject?  ")).toBe("Does FXMSS reject?");
    expect(questionTextKey("Does FXMSS reject?")).not.toBe(questionTextKey("Does fxmss reject?"));
    expect(questionTextKey("Does parse_frame check x < limit?")).not.toBe(questionTextKey("Does parse_frame check x > limit?"));
    expect(questionTextKey("Does parse_frame check x <= limit?")).not.toBe(questionTextKey("Does parse_frame check x >= limit?"));
    expect(questionTextKey("Does foo_bar fail?")).not.toBe(questionTextKey("Does foo bar fail?"));
    expect(questionTextKey("Does `foo` fail?")).not.toBe(questionTextKey("Does foo fail?"));
    const base = { baseline: "R4", targets: ["SPC-a", "COD-b"] };
    expect(questionScopeKey(base)).toBe(questionScopeKey({ ...base, targets: ["COD-b", "SPC-a"] }));
    expect(questionScopeKey(base)).not.toBe(questionScopeKey({ ...base, baseline: "R3" }));
    expect(questionScopeKey(base)).not.toBe(questionScopeKey({ ...base, targets: ["SPC-a"] }));
    expect(questionScopeOf({ baseline: "R4", targets: JSON.stringify(base.targets) })).toEqual(base);
  });

  it("does not treat near-similar wording as identical or a merged record title as an answer", async () => {
    const env = makeEnv({ policy: { ...(structuredClone(POLICY) as Policy), dispatch: { ...POLICY.dispatch, answered_retire_after: 0 } } as Policy });
    emptyQueue(env);
    const topic = "merkle tree leaf domain separation in shrincs stateless signatures";
    addTask(env, { id: "TASK-009721", title: `Verify ${topic}`, baseline: "R4", targets: ["SPC-a"], priority: 90 });
    addTask(env, { id: "TASK-009722", title: `Check ${topic}`, baseline: "R4", targets: ["SPC-a"], priority: 85 });
    addTask(env, { id: "TASK-009723", title: "Record title matching open task is still not an answer", baseline: "R4", targets: ["SPC-a"], priority: 80 });

    const [a, b, c] = (await Promise.all([97_201, 97_202, 97_203].map((id) => contributor(env, id)))) as [string, string, string];
    expect((await tryClaim(env, a, "TASK-009721")).status).toBe(200);
    expect((await tryClaim(env, b, "TASK-009722")).status).toBe(200);
    expect((await tryClaim(env, c, "TASK-009723")).status).toBe(200);

    onMain(env, [grv(9723, { title: "Record title matching open task is still not an answer", summary: "s" })]);
    expect(row(env, "TASK-009723").base_state).toBe("open");
    expect(answerOf(env.ctx, row(env, "TASK-009723"))).toBeNull();
    expect(row(env, "TASK-009721").base_state).toBe("open");
    expect(row(env, "TASK-009722").base_state).toBe("open");
  });
});
