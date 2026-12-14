// No duplicate work (ADR 0037 amendment of 2026-12-13, policy/dispatch.yaml dispatch-5 `single_answer_kinds`): a
// lead-research question is issued to nobody, by next-task or by a claim, while
//   (a) an answer has merged,
//   (b) an answer waits in an open pull request, or
//   (c) someone holds an active lease on it (one holder at a time, whatever its slots),
// and it is offered again by itself when the lease ends without a submission or the pull request closes unmerged.
// Review kinds, area reviews and the like keep their several independent holders. Leases already active are not
// touched. Runs on the repository policy unless a test says otherwise. All IDs here are synthetic.
import { describe, expect, it } from "vitest";
import type { GraveyardFrontMatter, Policy, RecordFile, RepoContent } from "@shrincs/checker";
import { all, openDb } from "../src/db.ts";
import { sweep } from "../src/leases.ts";
import { liveState, taskRow, withheld, type TaskRow } from "../src/tasks.ts";
import { AGENT, MIN, POLICY, makeEnv, type TestEnv } from "./helpers.ts";

const profile = { capability: { tracks: ["cryptography", "engineering", "general"], tools: ["python"] } };
const ASKER = 9_500_001;
const REVIEW_KINDS = ["finding-review", "object-review", "statement-check"];

/** An open task: a question (lead-research), a review of a subject by ASKER, or any other kind. Three slots by default. */
function task(env: TestEnv, o: { id: string; kind?: string; priority?: number; slots?: number }): void {
  const kind = o.kind ?? "lead-research";
  const review = REVIEW_KINDS.includes(kind);
  const subject = review ? `FND-${o.id.slice(5)}` : kind === "lead-research" ? `ASK-${o.id.slice(5)}#question` : null;
  env.ctx.db.prepare(`INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, priority, points_basis, base_state, synthetic, subject, subject_round, subject_authors, subject_severity, available_at, imported_at)
    VALUES (?, ?, 't', 's', 1, 'general', 'T1', ?, ?, 'by-outcome', 'open', 1, ?, 1, ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`)
    .run(o.id, kind, o.slots ?? 3, o.priority ?? (review ? 0 : 90), subject, JSON.stringify([ASKER]), kind === "finding-review" ? "low" : null);
}

/** Only the tasks a test creates are open; lease IDs start past those the fixture's records cite. */
function emptyQueue(env: TestEnv): void {
  env.ctx.db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id != 'unsolicited-finding'").run();
  env.ctx.db.prepare("INSERT INTO counters (prefix, next) VALUES ('LSE', 9000) ON CONFLICT(prefix) DO UPDATE SET next = 9000").run();
}

async function contributor(env: TestEnv, id: number): Promise<string> {
  const t = await env.signIn(id, `u${id}`);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: profile })).status).toBe(200);
  return t;
}

const j = async (r: Response) => (await r.json()) as any;
const nextTask = async (env: TestEnv, t: string) => {
  env.clock.advance(11_000);
  return j(await env.req("POST", "/api/v1/leases/next", { token: t, body: { agent: AGENT } }));
};
const tryClaim = async (env: TestEnv, t: string, id: string) => {
  const r = await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task: id } });
  return { status: r.status, ...(await j(r)) };
};
const claim = async (env: TestEnv, t: string, id: string): Promise<string> => {
  const r = await tryClaim(env, t, id);
  expect(r.lease?.id, JSON.stringify(r)).toMatch(/^LSE-/);
  return r.lease.id as string;
};
const release = async (env: TestEnv, t: string, lease: string, reason: string) => {
  env.clock.advance(MIN);
  expect((await env.req("POST", `/api/v1/leases/${lease}/release`, { token: t, body: { reason } })).status).toBe(200);
};
const event = async (env: TestEnv, body: Record<string, unknown>) => expect((await env.internal("/internal/events", body)).status).toBe(200);
const link = async (env: TestEnv, t: string, lease: string, body: Record<string, unknown>) =>
  expect((await env.req("POST", `/api/v1/leases/${lease}/submissions`, { token: t, body: { claim: "c", evidence: "e", ...body } })).status).toBe(200);
const row = (env: TestEnv, id: string) => taskRow(env.ctx, id) as TaskRow;
const leaseStates = (env: TestEnv, id: string) => all<{ state: string }>(env.ctx.db, "SELECT state FROM leases WHERE task = ? ORDER BY id", id).map((l) => l.state);

const policyWith = (dispatch: Record<string, unknown>): Policy => {
  const p = structuredClone(POLICY) as Policy;
  Object.assign(p.dispatch, dispatch);
  return p;
};
const withoutRule = (): Policy => {
  const p = structuredClone(POLICY) as Policy;
  delete (p.dispatch as Record<string, unknown>).single_answer_kinds;
  return p;
};

const NOT_OFFERED = "(policy/dispatch.yaml single_answer_kinds)";

describe("the repository policy (dispatch-5)", () => {
  it("covers all single-deliverable kinds and no kind that needs several independent people", () => {
    expect(POLICY.dispatch).toMatchObject({
      version: "dispatch-8",
      single_answer_kinds: [
        "lead-research", "proof-new", "proof-recheck", "crosstest-adapter",
        "model-section", "explainer-module", "graph-curation", "triage", "baseline-update",
      ],
    });
    const kinds = POLICY.dispatch.single_answer_kinds as string[];
    for (const k of [...POLICY.leases.review_kinds, "area-review", "reproduce", "crosstest-vectors", "refute-attempt", "unsolicited-finding"]) expect(kinds).not.toContain(k);
  });
});

describe("(c) one holder at a time", () => {
  it("a question someone holds is not offered to a second person and a claim is refused as in-progress", async () => {
    const env = makeEnv();
    emptyQueue(env);
    task(env, { id: "TASK-009501" }); // three slots
    const [a, b] = [await contributor(env, 9_500_101), await contributor(env, 9_500_102)];
    expect((await nextTask(env, a)).task.id).toBe("TASK-009501");
    expect(liveState(env.ctx, row(env, "TASK-009501"))).toBe("open"); // two slots are free
    expect(withheld(env.ctx, row(env, "TASK-009501"))).toBe("in-progress");
    const none = await nextTask(env, b);
    expect(none).toMatchObject({ error: "no-work" });
    expect(none.reason).toContain("in-progress");
    const refused = await tryClaim(env, b, "TASK-009501");
    expect(refused).toMatchObject({ status: 409, error: "slot-taken" });
    expect(refused.reason).toMatch(/^in-progress: /);
    expect(refused.reason).toContain(NOT_OFFERED);
    expect(leaseStates(env, "TASK-009501")).toEqual(["active"]);
  });

  it("next-task gives each person a different question", async () => {
    const env = makeEnv();
    emptyQueue(env);
    for (const n of [1, 2, 3]) task(env, { id: `TASK-00951${n}`, priority: 90 - n });
    const got: string[] = [];
    for (const id of [9_500_111, 9_500_112, 9_500_113]) got.push((await nextTask(env, await contributor(env, id))).task.id);
    expect(got).toEqual(["TASK-009511", "TASK-009512", "TASK-009513"]);
    expect(await nextTask(env, await contributor(env, 9_500_114))).toMatchObject({ error: "no-work" });
  });

  it("a lease released without a submission frees the question for the next person", async () => {
    const env = makeEnv();
    emptyQueue(env);
    task(env, { id: "TASK-009521" });
    const [a, b] = [await contributor(env, 9_500_121), await contributor(env, 9_500_122)];
    const la = await claim(env, a, "TASK-009521");
    expect(await nextTask(env, b)).toMatchObject({ error: "no-work" });
    await release(env, a, la, "time-exhausted");
    expect(withheld(env.ctx, row(env, "TASK-009521"))).toBeNull();
    expect((await nextTask(env, b)).task.id).toBe("TASK-009521");
  });

  it("a lease that expires without a submission frees the question for the next person", async () => {
    const env = makeEnv();
    emptyQueue(env);
    task(env, { id: "TASK-009531" });
    const [a, b] = [await contributor(env, 9_500_131), await contributor(env, 9_500_132)];
    const la = await claim(env, a, "TASK-009531");
    expect((await tryClaim(env, b, "TASK-009531")).error).toBe("slot-taken");
    env.clock.advance((POLICY.leases.expire_after_silence_minutes + 1) * MIN);
    expect(sweep(env.ctx).expired).toEqual([la]);
    expect(await claim(env, b, "TASK-009531")).toMatch(/^LSE-/);
    expect(leaseStates(env, "TASK-009531")).toEqual(["expired", "active"]);
  });
});

describe("(b) an answer waiting in an open pull request", () => {
  it("a question whose closing pull request is open is not issued; it returns when the pull request closes unmerged", async () => {
    const env = makeEnv();
    emptyQueue(env);
    task(env, { id: "TASK-009541" });
    const [a, b] = [await contributor(env, 9_500_141), await contributor(env, 9_500_142)];
    const la = await claim(env, a, "TASK-009541");
    await event(env, { type: "pr.opened", pr: 9541, author: 9_500_141, lease: la });
    await link(env, a, la, { pr: 9541 });
    // The lease is fulfilled and two of three slots are free: before this rule both were handed out.
    expect(leaseStates(env, "TASK-009541")).toEqual(["fulfilled"]);
    expect(liveState(env.ctx, row(env, "TASK-009541"))).toBe("open");
    expect(withheld(env.ctx, row(env, "TASK-009541"))).toBe("answer-in-review");
    const none = await nextTask(env, b);
    expect(none).toMatchObject({ error: "no-work" });
    expect(none.reason).toContain("answer-in-review");
    const refused = await tryClaim(env, b, "TASK-009541");
    expect(refused).toMatchObject({ status: 409, error: "task-not-open" });
    expect(refused.reason).toMatch(/^answer-in-review: /);
    expect(refused.reason).toContain(NOT_OFFERED);
    // Closed without merging: nothing answers the question, so it is offered again.
    await event(env, { type: "pr.closed", pr: 9541 });
    expect(withheld(env.ctx, row(env, "TASK-009541"))).toBeNull();
    expect((await nextTask(env, b)).task.id).toBe("TASK-009541");
    expect(leaseStates(env, "TASK-009541")).toEqual(["fulfilled", "active"]);
  });

  it("a finding pull request under the question's lease counts, also after the holder released the lease", async () => {
    const env = makeEnv();
    emptyQueue(env);
    task(env, { id: "TASK-009551" });
    const [a, b] = [await contributor(env, 9_500_151), await contributor(env, 9_500_152)];
    const r = await tryClaim(env, a, "TASK-009551");
    const la = r.lease.id as string;
    const fnd = (r.reserved_ids as string[]).find((x) => x.startsWith("FND-")) as string;
    await event(env, { type: "pr.opened", pr: 9551, author: 9_500_151, lease: la });
    await link(env, a, la, { pr: 9551, finding_id: fnd }); // not closing: the lease stays active
    await release(env, a, la, "submitted");
    expect(leaseStates(env, "TASK-009551")).toEqual(["released"]);
    expect(withheld(env.ctx, row(env, "TASK-009551"))).toBe("answer-in-review");
    expect((await tryClaim(env, b, "TASK-009551")).error).toBe("task-not-open");
    await event(env, { type: "pr.closed", pr: 9551 });
    expect(await claim(env, b, "TASK-009551")).toMatch(/^LSE-/);
  });

  it("a pull request the gate recorded under the lease counts before the holder links it", async () => {
    const env = makeEnv();
    emptyQueue(env);
    task(env, { id: "TASK-009561" });
    const [a, b] = [await contributor(env, 9_500_161), await contributor(env, 9_500_162)];
    const la = await claim(env, a, "TASK-009561");
    await event(env, { type: "pr.opened", pr: 9561, author: 9_500_161, lease: la });
    await release(env, a, la, "submitted"); // released as submitted, no submission linked yet
    expect(withheld(env.ctx, row(env, "TASK-009561"))).toBe("answer-in-review");
    expect(await nextTask(env, b)).toMatchObject({ error: "no-work" });
    await event(env, { type: "pr.closed", pr: 9561 });
    expect((await nextTask(env, b)).task.id).toBe("TASK-009561");
  });
});

describe("(a) an answer that has merged", () => {
  const grv = (n: number, subject: string): RecordFile<GraveyardFrontMatter> => ({
    path: `graveyard/GRV-${String(n).padStart(6, "0")}.md`, body: "",
    data: {
      id: `GRV-${String(n).padStart(6, "0")}`, type: "graveyard", title: "Null result", summary: "s", authors: [ASKER + 99], agent: AGENT, created: "2026-12-12",
      updated: "2026-12-12", license: "MIT", kind: "null-result", subject, reason_code: "other", what_was_tried: "w", where_it_broke: "w",
    } as unknown as GraveyardFrontMatter,
  });

  // answered_retire_after 99 keeps the task's base state open, so only the issue rule stands between it and a lease.
  it("a merged closing pull request: never issued again, whatever answered_retire_after says", async () => {
    const env = makeEnv({ policy: policyWith({ answered_retire_after: 99 }) });
    emptyQueue(env);
    task(env, { id: "TASK-009571" });
    const [a, b] = [await contributor(env, 9_500_171), await contributor(env, 9_500_172)];
    const la = await claim(env, a, "TASK-009571");
    await event(env, { type: "pr.opened", pr: 9571, author: 9_500_171, lease: la });
    await link(env, a, la, { pr: 9571 });
    await event(env, { type: "pr.merged", pr: 9571 });
    expect(row(env, "TASK-009571").base_state).toBe("open");
    expect(liveState(env.ctx, row(env, "TASK-009571"))).toBe("open");
    expect(withheld(env.ctx, row(env, "TASK-009571"))).toBe("answered");
    const none = await nextTask(env, b);
    expect(none).toMatchObject({ error: "no-work" });
    expect(none.reason).toContain("answered");
    const refused = await tryClaim(env, b, "TASK-009571");
    expect(refused).toMatchObject({ status: 409, error: "task-not-open" });
    expect(refused.reason).toMatch(/^answered: /);
    expect(leaseStates(env, "TASK-009571")).toEqual(["fulfilled"]);
  });

  it("a record on main that cites the question: never issued", async () => {
    const env = makeEnv({ policy: policyWith({ answered_retire_after: 99 }) });
    emptyQueue(env);
    task(env, { id: "TASK-009581" });
    env.ctx.repo = { ...(env.ctx.repo as RepoContent), graveyard: [grv(958, "TASK-009581")] };
    const b = await contributor(env, 9_500_182);
    expect(await nextTask(env, b)).toMatchObject({ error: "no-work" });
    expect((await tryClaim(env, b, "TASK-009581")).reason).toMatch(/^answered: /);
    expect(leaseStates(env, "TASK-009581")).toEqual([]);
  });
});

describe("kinds that need several independent people are not covered", () => {
  for (const kind of REVIEW_KINDS) {
    it(`${kind}: every slot goes to a different person at the same time, through next-task`, async () => {
      const env = makeEnv();
      emptyQueue(env);
      task(env, { id: "TASK-009601", kind, slots: 3 });
      expect(withheld(env.ctx, row(env, "TASK-009601"))).toBeNull();
      const people = [await contributor(env, 9_500_201), await contributor(env, 9_500_202), await contributor(env, 9_500_203)];
      for (const t of people) expect((await nextTask(env, t)).task.id).toBe("TASK-009601");
      expect(leaseStates(env, "TASK-009601")).toEqual(["active", "active", "active"]);
      // Independence is unchanged: nobody holds two slots, and a full task is offered to nobody.
      expect(await nextTask(env, people[0] as string)).toMatchObject({ error: "no-work" });
      expect(await nextTask(env, await contributor(env, 9_500_204))).toMatchObject({ error: "no-work" });
    });
  }

  it("a finding review with one review already in an open pull request is still issued to the next reviewers", async () => {
    const env = makeEnv();
    emptyQueue(env);
    task(env, { id: "TASK-009611", kind: "finding-review", slots: 3 });
    const [a, b, c] = [await contributor(env, 9_500_211), await contributor(env, 9_500_212), await contributor(env, 9_500_213)];
    const first = await nextTask(env, a);
    await event(env, { type: "pr.opened", pr: 9611, author: 9_500_211, lease: first.lease.id });
    await link(env, a, first.lease.id, { pr: 9611 });
    expect((await nextTask(env, b)).task.id).toBe("TASK-009611");
    await event(env, { type: "pr.merged", pr: 9611 });
    expect((await nextTask(env, c)).task.id).toBe("TASK-009611");
    expect(leaseStates(env, "TASK-009611")).toEqual(["fulfilled", "active", "active"]);
  });

  for (const kind of ["area-review", "reproduce", "crosstest-vectors"]) {
    it(`${kind}: two people hold it at once, and it is still issued while one answer is in an open pull request`, async () => {
      const env = makeEnv();
      emptyQueue(env);
      task(env, { id: "TASK-009621", kind, slots: 3 });
      const [a, b, c] = [await contributor(env, 9_500_221), await contributor(env, 9_500_222), await contributor(env, 9_500_223)];
      const la = await claim(env, a, "TASK-009621");
      await claim(env, b, "TASK-009621");
      await event(env, { type: "pr.opened", pr: 9621, author: 9_500_221, lease: la });
      await link(env, a, la, { pr: 9621, closing: true });
      expect((await nextTask(env, c)).task.id).toBe("TASK-009621");
      expect(leaseStates(env, "TASK-009621")).toEqual(["fulfilled", "active", "active"]);
    });
  }
});

describe("the rule is policy", () => {
  it("without single_answer_kinds a question is issued to several people at once, as before", async () => {
    const env = makeEnv({ policy: withoutRule() });
    emptyQueue(env);
    task(env, { id: "TASK-009631" });
    const [a, b, c] = [await contributor(env, 9_500_231), await contributor(env, 9_500_232), await contributor(env, 9_500_233)];
    const la = await claim(env, a, "TASK-009631");
    await claim(env, b, "TASK-009631");
    await event(env, { type: "pr.opened", pr: 9631, author: 9_500_231, lease: la });
    await link(env, a, la, { pr: 9631 });
    expect((await nextTask(env, c)).task.id).toBe("TASK-009631");
  });

  it("a kind added to the list gets one holder at a time", async () => {
    const env = makeEnv({ policy: policyWith({ single_answer_kinds: ["lead-research", "graph-curation"] }) });
    emptyQueue(env);
    task(env, { id: "TASK-009641", kind: "graph-curation", slots: 2 });
    const [a, b] = [await contributor(env, 9_500_241), await contributor(env, 9_500_242)];
    await claim(env, a, "TASK-009641");
    expect((await tryClaim(env, b, "TASK-009641")).reason).toMatch(/^in-progress: /);
  });
});

describe("leases already active are not touched", () => {
  it("two holders from before the rule keep their leases, heartbeat and submit; nobody joins them", async () => {
    const env = makeEnv({ policy: withoutRule() });
    emptyQueue(env);
    task(env, { id: "TASK-009651" });
    const [a, b, c] = [await contributor(env, 9_500_251), await contributor(env, 9_500_252), await contributor(env, 9_500_253)];
    const la = await claim(env, a, "TASK-009651");
    const lb = await claim(env, b, "TASK-009651");
    env.ctx.policy = POLICY; // the release that turns the rule on
    expect((await tryClaim(env, c, "TASK-009651")).error).toBe("slot-taken");
    env.clock.advance(6 * MIN);
    for (const [t, l] of [[a, la], [b, lb]] as const) {
      expect(await j(await env.req("POST", `/api/v1/leases/${l}/heartbeat`, { token: t, body: {} }))).toMatchObject({ state: "active", signal: "continue" });
    }
    await link(env, a, la, { pr: 9651 });
    await link(env, b, lb, { pr: 9652 });
    expect(leaseStates(env, "TASK-009651")).toEqual(["fulfilled", "fulfilled"]);
  });
});

describe("the open-pull-request lookup uses an index (migration v13)", () => {
  it("searches prs_lease", () => {
    const plan = all<{ detail: string }>(openDb(":memory:"), "EXPLAIN QUERY PLAN SELECT 1 AS x FROM leases l JOIN prs p ON p.lease = l.id WHERE l.task = 'T' AND p.state = 'open' LIMIT 1").map((r) => r.detail).join(" | ");
    expect(plan).toMatch(/SEARCH \w+ USING (COVERING )?INDEX prs_lease\b/);
    expect(plan).not.toMatch(/\bSCAN (leases|prs)\b(?! USING)/);
  });
});
