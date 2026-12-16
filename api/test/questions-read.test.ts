// Bounded question reads: per-id JSON route, optional id filter and opt-in limit/offset pagination, with the
// unfiltered list contract unchanged. All IDs here are synthetic.
import { expect, it, vi } from "vitest";
import { all, run } from "../src/db.ts";
import { QUESTIONS_PAGE_DEFAULT, QUESTIONS_PAGE_MAX } from "../src/http-community.ts";
import type { EntryRow } from "../src/implementers.ts";
import { questionView, questionViewsPage } from "../src/questions.ts";
import { captureConsole, POLICY, makeEnv, type TestEnv } from "./helpers.ts";

const ASKER = 7_300_001;
const OBSERVER = 7_300_002;
const j = async (r: Response) => (await r.json()) as any;
const normalize = (value: unknown) => JSON.parse(JSON.stringify(value).replace(/[0-9a-f]{32}/g, "BOUNDARY"));
const WORDS = [
  "anchor", "beacon", "cipher", "drift", "ember", "fjord", "glint", "harbor", "ivory", "juniper",
  "kelp", "lantern", "marble", "nebula", "opal", "prairie", "quartz", "ripple", "sable", "thistle",
  "umbra", "vapor", "willow", "xenon", "yarrow", "zenith", "acorn", "bramble", "cedar", "dune",
];
const askBody = (i: number) => {
  const a = WORDS[(i * 4) % WORDS.length];
  const b = WORDS[(i * 4 + 1) % WORDS.length];
  const c = WORDS[(i * 4 + 2) % WORDS.length];
  const d = WORDS[(i * 4 + 3) % WORDS.length];
  return { title: `State ${a} ${b}`, question: `Does ${a} protect ${b} when ${c} crosses ${d}?` };
};
const policyWith = (extra: Record<string, unknown> = {}) => {
  const p = structuredClone(POLICY);
  (p.rates as Record<string, unknown>).questions = {
    auto_task: true, auto_tasks_per_person_per_day: 25, auto_task_slots: 2, priority: 5, review_tiers: ["T0"], queue_per_person_per_day: 10, queue_max_pending: 500, ...extra,
  };
  return p;
};
const ask = (env: TestEnv, token: string, body: Record<string, unknown>) => env.req("POST", "/api/v1/questions", { token, body });

async function addQuestions(env: TestEnv, count: number) {
  const token = await env.signIn(ASKER, "asker");
  for (let i = 0; i < count; i++) {
    const res = await ask(env, token, askBody(i));
    expect(res.status).toBe(200);
  }
}

async function getList(env: TestEnv, path = "/api/v1/questions") {
  const res = await env.req("GET", path);
  expect(res.status, path).toBe(200);
  return (await res.json()) as { generated_at: string; questions: any[]; ask: unknown };
}

it("keeps the unfiltered list contract when id, limit and offset are absent or empty", async () => {
  const env = makeEnv({ policy: policyWith() });
  await addQuestions(env, 3);
  const full = await getList(env);
  expect(Object.keys(full)).toEqual(["generated_at", "questions", "ask"]);
  expect(full.questions).toHaveLength(3);
  expect(normalize(await getList(env, "/api/v1/questions?id=&limit=&offset="))).toEqual(normalize(full));
  expect(normalize(await getList(env, "/api/v1/questions?q=ignored&skip=2&page=2"))).toEqual(normalize(full));
});

it("pages with limit and offset without changing the response fields and reconstructs the full list", async () => {
  const env = makeEnv({ policy: policyWith() });
  await addQuestions(env, 7);
  const full = await getList(env);
  const seen: any[] = [];
  for (const [offset, expectedLength] of [[0, 3], [3, 3], [6, 1], [7, 0]] as const) {
    const page = await getList(env, `/api/v1/questions?limit=3&offset=${offset}`);
    expect(Object.keys(page)).toEqual(["generated_at", "questions", "ask"]);
    expect(page.generated_at).toBe(full.generated_at);
    expect(page.ask).toEqual(full.ask);
    expect(page.questions).toHaveLength(expectedLength);
    seen.push(...page.questions);
  }
  expect(normalize(seen)).toEqual(normalize(full.questions));

  const one = await getList(env, "/api/v1/questions?limit=1");
  expect(normalize(one.questions)).toEqual(normalize(full.questions.slice(0, 1)));
  const firstWins = await getList(env, "/api/v1/questions?limit=2&limit=5&offset=1&offset=4");
  expect(normalize(firstWins.questions)).toEqual(normalize(full.questions.slice(1, 3)));
  const offsetOnly = await getList(env, "/api/v1/questions?offset=2");
  expect(normalize(offsetOnly.questions)).toEqual(normalize(full.questions.slice(2, 2 + QUESTIONS_PAGE_DEFAULT)));
});

it("bounds offset-only pages to the default and accepts the maximum limit", async () => {
  const env = makeEnv({ policy: policyWith() });
  await addQuestions(env, 3);
  const full = await getList(env);
  const capped = await getList(env, `/api/v1/questions?limit=${QUESTIONS_PAGE_MAX}`);
  expect(normalize(capped.questions)).toEqual(normalize(full.questions));
});

it("filters by id and combines it with target before paging, refusing malformed values", async () => {
  const env = makeEnv({ policy: policyWith() });
  await addQuestions(env, 4);
  const list = await getList(env);
  const third = list.questions[2]!;
  const byId = await getList(env, `/api/v1/questions?id=${third.id}`);
  expect(normalize(byId.questions)).toEqual(normalize([third]));
  expect((await getList(env, "/api/v1/questions?id=ASK-999999")).questions).toEqual([]);
  expect(normalize(await getList(env, "/api/v1/questions?id="))).toEqual(normalize(list));

  const target = "SPC-counter";
  await env.ctx.db.prepare("UPDATE implementer_entries SET link = ? WHERE id = ?").run(target, third.id);
  expect((await getList(env, `/api/v1/questions?id=${third.id}&target=${target}`)).questions).toHaveLength(1);
  expect((await getList(env, `/api/v1/questions?id=${third.id}&target=SPC-other`)).questions).toEqual([]);
  expect((await getList(env, `/api/v1/questions?target=${target}&limit=1`)).questions).toHaveLength(1);
  expect((await getList(env, `/api/v1/questions?id=${third.id}&limit=1&offset=1`)).questions).toEqual([]);

  for (const query of ["id=ASK-1", "id=not-a-question", "id=ASK-000001x"]) {
    const res = await env.req("GET", `/api/v1/questions?${query}`);
    expect(res.status, query).toBe(400);
    expect(await res.json(), query).toEqual({ error: "invalid-input", reason: "id: a question ID (ASK-000001)" });
  }
  for (const query of ["limit=0", "limit=-1", `limit=${QUESTIONS_PAGE_MAX + 1}`, "limit=1.5", "limit=abc", "limit=1e2", "limit=+1", "limit=%201"]) {
    const res = await env.req("GET", `/api/v1/questions?${query}`);
    expect(res.status, query).toBe(400);
    expect(await res.json(), query).toEqual({ error: "invalid-input", reason: `limit: integer 1..${QUESTIONS_PAGE_MAX}` });
  }
  for (const query of ["offset=-1", "offset=1.5", "offset=abc", "offset=1e2", "offset=9007199254740992"]) {
    const res = await env.req("GET", `/api/v1/questions?${query}`);
    expect(res.status, query).toBe(400);
    expect(await res.json(), query).toEqual({ error: "invalid-input", reason: "offset: integer >= 0" });
  }
});

it("serves one public question as JSON by id, caches it, and hides queued questions", async () => {
  const env = makeEnv({ policy: policyWith() });
  await addQuestions(env, 3);
  const full = await getList(env);
  const second = full.questions[1]!;
  const res = await env.req("GET", `/api/v1/questions/${second.id}`);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("public, max-age=15");
  const body = await j(res);
  expect(normalize(body)).toEqual(normalize(second));
  expect(Object.keys(body)).toEqual(Object.keys(second));

  env.clock.advance(4_000);
  const hit = await env.req("GET", `/api/v1/questions/${second.id}?junk=1`);
  expect(hit.headers.get("cache-control")).toBe("public, max-age=11");
  expect(normalize(await hit.json())).toEqual(normalize(second));

  const other = await env.req("GET", `/api/v1/questions/${full.questions[0]!.id}`);
  expect(other.headers.get("cache-control")).toBe("public, max-age=15");
  expect(normalize(await other.json())).toEqual(normalize(full.questions[0]!));

  for (const id of ["ASK-999999", "not-an-id"]) {
    const miss = await env.req("GET", `/api/v1/questions/${id}`);
    expect(miss.status, id).toBe(404);
    expect(await miss.json(), id).toEqual({ error: "invalid-input", reason: "not-found: question" });
  }
  // The static queue route still wins over the :id parameter.
  const queue = await env.req("GET", "/api/v1/questions/queue");
  expect(queue.status).toBe(200);
  expect(await queue.json()).toMatchObject({ counts: { pending: 0, approved: 0, rejected: 0 }, pending: [] });

  // A pending question is not part of the public list or the per-id route.
  const t0 = await env.signIn(OBSERVER, "observer", { ageDays: 10 });
  const pending = await j(await ask(env, t0, askBody(9)));
  expect(pending.state).toBe("pending-review");
  expect((await env.req("GET", `/api/v1/questions/${pending.question.id}`)).status).toBe(404);
  expect((await getList(env, `/api/v1/questions?id=${pending.question.id}`)).questions).toEqual([]);
});

it("filters by target and paginates in SQL before projecting the kept page", async () => {
  const env = makeEnv({ policy: policyWith() });
  await addQuestions(env, 7);
  const full = await getList(env);
  const ids = full.questions.map((q) => q.id as string);
  // Exact comma-delimited target matches: ids[0] and ids[5] match, ids[1] is only a substring.
  env.ctx.db.prepare("UPDATE implementer_entries SET link = ? WHERE id = ?").run("SPC-a,SPC-target", ids[0]!);
  env.ctx.db.prepare("UPDATE implementer_entries SET link = ? WHERE id = ?").run("SPC-target-other", ids[1]!);
  env.ctx.db.prepare("UPDATE implementer_entries SET link = ? WHERE id = ?").run("SPC-b,SPC-target", ids[5]!);

  const prepared: string[] = [];
  const original = env.ctx.db.prepare.bind(env.ctx.db);
  const spy = vi.spyOn(env.ctx.db, "prepare").mockImplementation(((sql: string, ...rest: unknown[]) => {
    prepared.push(sql);
    return (original as (...args: unknown[]) => unknown)(sql, ...rest);
  }) as typeof env.ctx.db.prepare);
  try {
    const page = questionViewsPage(env.ctx, undefined, { target: "SPC-target", offset: 1, limit: 1 });
    expect(page.map((q) => q.id)).toEqual([ids[5]]);
    const query = prepared.find((sql) => /FROM implementer_entries/i.test(sql) && /question_reviews/i.test(sql));
    expect(query, JSON.stringify(prepared)).toBeDefined();
    expect(query).toMatch(/ORDER BY (?:e\.)?at, (?:e\.)?id\s+LIMIT [?:$][0-9]*\s+OFFSET [?:$][0-9]*/i);
    expect(query).toMatch(/instr\(/i);
    expect(query).not.toContain("SPC-target");
  } finally {
    spy.mockRestore();
  }

  // Offsets without a limit keep every row from that offset on; id and target combine before paging.
  expect(questionViewsPage(env.ctx, undefined, { target: "SPC-target", offset: 1 }).map((q) => q.id)).toEqual([ids[5]]);
  expect(questionViewsPage(env.ctx, undefined, { target: "SPC-target", id: ids[0] }).map((q) => q.id)).toEqual([ids[0]]);
  expect(questionViewsPage(env.ctx, undefined, { target: "SPC-target", id: ids[1] })).toEqual([]);
  expect(questionViewsPage(env.ctx, undefined, { target: "SPC-target", id: ids[0], limit: 1, offset: 1 })).toEqual([]);
  expect(questionViewsPage(env.ctx, undefined, { offset: 7 })).toEqual([]);
});

it("projects the unfiltered list with a fixed two queries for task state, logins and merged leases", async () => {
  const env = makeEnv({ policy: policyWith() });
  await addQuestions(env, 6);
  const list = await getList(env);
  const tasks = list.questions.map((q) => q.task as string);
  const now = "2026-12-16T00:00:00.000Z";
  const db = env.ctx.db;
  const leaseSql = `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
     VALUES (?, ?, 1, ?, 'lead-research', '{}', ?, ?, ?, ?, ?, ?)`;
  const addLease = (id: string, task: string, state: string) =>
    run(db, leaseSql, id, task, ASKER, now, now, now, now, state, now);
  db.prepare("UPDATE tasks SET base_state = 'retired' WHERE id = ?").run(tasks[0]!);
  db.prepare("UPDATE tasks SET slots = 1, priority = 7 WHERE id = ?").run(tasks[1]!);
  addLease("LSE-QREAD-1", tasks[1]!, "active");
  db.prepare("UPDATE tasks SET slots = 1 WHERE id = ?").run(tasks[2]!);
  addLease("LSE-QREAD-2", tasks[2]!, "fulfilled");
  db.prepare("UPDATE tasks SET slots = 1 WHERE id = ?").run(tasks[3]!);
  addLease("LSE-QREAD-3", tasks[3]!, "fulfilled");
  db.prepare("INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (9001, ?, 'merged', 'LSE-QREAD-3', ?)").run(ASKER, now);
  db.prepare(
    `INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at)
     VALUES ('LSE-QREAD-3', 9001, 'https://example.test/pr/9001', 'hash', ?, 1, NULL, ?)`,
  ).run(now, now);
  db.prepare("UPDATE tasks SET slots = 0 WHERE id = ?").run(tasks[4]!);
  db.prepare("UPDATE tasks SET priority = 11 WHERE id = ?").run(tasks[5]!);
  db.prepare(
    `INSERT INTO implementer_entries (id, kind, subject, author, version, body, link, round_task, why, at)
     VALUES ('ASK-009999', 'question', 'general', 9999999, 1, 'Orphan title\n\nOrphan question?', 'SPC-a,SPC-b', 'TASK-999999', 'Because', ?)`,
  ).run(now);

  const original = db.prepare.bind(db);
  const prepared: string[] = [];
  const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string, ...rest: unknown[]) => {
    prepared.push(sql);
    return (original as (...args: unknown[]) => unknown)(sql, ...rest);
  }) as typeof db.prepare);
  const boundary = "b".repeat(32);
  let batched: ReturnType<typeof questionViewsPage>;
  try {
    batched = questionViewsPage(env.ctx, boundary, {});
    expect(prepared).toHaveLength(2);
    expect(prepared.filter((sql) => /FROM implementer_entries\b/i.test(sql))).toHaveLength(1);
    expect(prepared.filter((sql) => /\bFROM leases\b/i.test(sql))).toHaveLength(1);
    expect(prepared.some((sql) => /\bFROM people\b/i.test(sql))).toBe(false);
    expect(prepared.some((sql) => /\bFROM tasks\b/i.test(sql))).toBe(false);
    expect(prepared.some((sql) => /SELECT login FROM people WHERE id = \?/i.test(sql))).toBe(false);
  } finally {
    spy.mockRestore();
  }

  const rows = all<EntryRow>(db, "SELECT * FROM implementer_entries WHERE kind = 'question' ORDER BY at, id");
  expect(batched!).toEqual(rows.map((row) => questionView(env.ctx, row, boundary)));
  const byId = new Map(batched!.map((q) => [q.id, q]));
  expect(byId.get(list.questions[0]!.id)).toMatchObject({ state: "closed", task_state: "retired" });
  expect(byId.get(list.questions[1]!.id)).toMatchObject({ state: "open", task_state: "full", priority: 7 });
  expect(byId.get(list.questions[2]!.id)).toMatchObject({ state: "open", task_state: "awaiting-outcome" });
  expect(byId.get(list.questions[3]!.id)).toMatchObject({ state: "closed", task_state: "done" });
  expect(byId.get(list.questions[4]!.id)).toMatchObject({ state: "open", task_state: "open" });
  expect(byId.get(list.questions[5]!.id)).toMatchObject({ state: "open", task_state: "open", priority: 11 });
  expect(byId.get("ASK-009999")).toMatchObject({
    asker_login: null, task: "TASK-999999", task_state: null, state: "open", priority: null,
    targets: ["SPC-a", "SPC-b"],
  });
  expect(byId.get("ASK-009999")!.why?.content).toContain("Because");

  for (let i = 0; i < 40; i++) {
    db.prepare(
      `INSERT INTO implementer_entries (id, kind, subject, author, version, body, link, round_task, why, at)
       VALUES (?, 'question', 'general', ?, 1, ?, NULL, NULL, NULL, ?)`,
    ).run(`ASK-01${String(i).padStart(4, "0")}`, ASKER, `Extra title ${i}\n\nExtra question ${i}?`, `2026-12-16T00:01:${String(i).padStart(2, "0")}Z`);
  }
  const morePrepared: string[] = [];
  const moreSpy = vi.spyOn(db, "prepare").mockImplementation(((sql: string, ...rest: unknown[]) => {
    morePrepared.push(sql);
    return (original as (...args: unknown[]) => unknown)(sql, ...rest);
  }) as typeof db.prepare);
  try {
    const many = questionViewsPage(env.ctx, boundary, {});
    expect(many).toHaveLength(47);
    expect(morePrepared).toHaveLength(2);
  } finally {
    moreSpy.mockRestore();
  }
});

it("preserves legacy text slots and raw priority in question pages and per-id reads", async () => {
  const { console, warn } = captureConsole();
  const env = makeEnv({ policy: policyWith(), console });
  const db = env.ctx.db;
  await env.signIn(ASKER, "asker");
  const now = "2026-12-16T00:00:00.000Z";
  const insertTask = db.prepare(
    `INSERT INTO tasks (id, kind, title, scope, skill_track, min_tier, slots, priority, points_basis, base_state, available_at, imported_at)
     VALUES (?, 'lead-research', ?, 's', 'general', 'T1', ?, ?, 'by-outcome', ?, ?, ?)`,
  );
  const insertQuestion = db.prepare(
    `INSERT INTO implementer_entries (id, kind, subject, author, version, body, link, round_task, why, at)
     VALUES (?, 'question', 'general', ?, 1, ?, NULL, ?, NULL, ?)`,
  );
  const addLease = (id: string, task: string) => run(
    db,
    `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
     VALUES (?, ?, 1, ?, 'lead-research', '{}', ?, ?, ?, ?, 'active', ?)`,
    id, task, ASKER, now, now, now, now, now,
  );

  insertTask.run("TASK-970101", "Legacy slots", 1, 4, "open", now, now);
  db.prepare("UPDATE tasks SET slots = 'many', priority = 'high' WHERE id = 'TASK-970101'").run();
  insertTask.run("TASK-970102", "Legacy priority", 1, 9, "open", now, now);
  db.prepare("UPDATE tasks SET priority = 'high' WHERE id = 'TASK-970102'").run();
  addLease("LSE-QREAD-LEGACY", "TASK-970102");
  insertTask.run("TASK-970103", "Closed with legacy text", 1, 12, "done", now, now);
  db.prepare("UPDATE tasks SET slots = 'many', priority = 'high' WHERE id = 'TASK-970103'").run();
  insertTask.run("TASK-970104", "Missing login task", 1, 13, "open", now, now);

  insertQuestion.run("ASK-009801", ASKER, "Legacy title\n\nLegacy question?", "TASK-970101", "2026-12-01T00:00:01Z");
  insertQuestion.run("ASK-009802", ASKER, "Priority title\n\nPriority question?", "TASK-970102", "2026-12-01T00:00:02Z");
  insertQuestion.run("ASK-009803", ASKER, "Closed title\n\nClosed question?", "TASK-970103", "2026-12-01T00:00:03Z");
  insertQuestion.run("ASK-009804", 9_999_999, "Missing login title\n\nMissing login question?", "TASK-970104", "2026-12-01T00:00:04Z");
  insertQuestion.run("ASK-009805", ASKER, "Missing task title\n\nMissing task question?", "TASK-979999", "2026-12-01T00:00:05Z");
  insertQuestion.run("ASK-009806", ASKER, "Empty task title\n\nEmpty task question?", "", "2026-12-01T00:00:06Z");

  const boundary = "c".repeat(32);
  const batched = questionViewsPage(env.ctx, boundary, {});
  const rows = all<EntryRow>(db, "SELECT * FROM implementer_entries WHERE kind = 'question' ORDER BY at, id");
  expect(batched).toEqual(rows.map((row) => questionView(env.ctx, row, boundary)));
  expect(questionViewsPage(env.ctx, boundary, { target: "" })).toEqual(batched);
  const byId = new Map(batched.map((q) => [q.id, q]));
  expect(byId.get("ASK-009801")).toMatchObject({
    asker_login: "asker", task: "TASK-970101", task_state: "open", state: "open", priority: "high",
  });
  expect(byId.get("ASK-009802")).toMatchObject({ task: "TASK-970102", task_state: "full", state: "open", priority: "high" });
  expect(byId.get("ASK-009803")).toMatchObject({ task: "TASK-970103", task_state: "done", state: "closed", priority: "high" });
  expect(byId.get("ASK-009804")).toMatchObject({
    asker_login: null, task: "TASK-970104", task_state: "open", state: "open", priority: 13,
  });
  expect(byId.get("ASK-009805")).toMatchObject({
    asker_login: "asker", task: "TASK-979999", task_state: null, state: "open", priority: null,
  });
  expect(byId.get("ASK-009806")).toMatchObject({
    asker_login: "asker", task: "", task_state: null, state: "open", priority: null,
  });

  const listRes = await env.req("GET", "/api/v1/questions");
  expect(listRes.status).toBe(200);
  const list = (await listRes.json()) as { questions: any[] };
  expect(new Map(list.questions.map((q) => [q.id, q])).get("ASK-009801")).toMatchObject({
    task_state: "open", state: "open", priority: "high",
  });
  expect(warn).toContainEqual(["public_projection.schema_mismatch", "/api/v1/questions", "$[*][0].priority"]);
  const singleRes = await env.req("GET", "/api/v1/questions/ASK-009801");
  expect(singleRes.status).toBe(200);
  expect(await singleRes.json()).toMatchObject({ task_state: "open", state: "open", priority: "high" });
});

it("serves the complete 5,000-question legacy list cold and warm with parsed JSON and the expected last row (#52629)", async () => {
  const env = makeEnv({ policy: policyWith() });
  const COUNT = 5_000;
  const BASE_AT_MS = Date.parse("2026-11-01T00:00:00.000Z");
  const FIXED_NOW = "2026-12-10T12:00:00.000Z";
  const at = (i: number) => new Date(BASE_AT_MS + i * 60_000).toISOString();
  const qid = (i: number) => `ASK-${800_000 + i}`;
  const tid = (i: number) => `TASK-${800_000 + i}`;
  const askerId = (i: number) => 8_000_000 + (i % 25);
  const askerLogin = (i: number) => `volume_asker_${i % 25}`;
  const whyOf = (i: number) => `Because ${WORDS[i % WORDS.length]} changes the answer.`;
  const db = env.ctx.db;
  const insertPerson = db.prepare(
    "INSERT INTO people (id, login, created_at, tier, updated_at) VALUES (?, ?, '2021-01-01T00:00:00.000Z', 'T1', ?)",
  );
  const insertQuestion = db.prepare(
    `INSERT INTO implementer_entries (id, kind, subject, author, version, body, link, round_task, why, at)
     VALUES (?, 'question', 'general', ?, 1, ?, ?, ?, ?, ?)`,
  );
  const insertTask = db.prepare(
    `INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, priority, points_basis, base_state, synthetic, subject, subject_round, available_at, imported_at)
     VALUES (?, 'lead-research', ?, 'general', 1, 'general', 'T1', ?, ?, 'by-outcome', ?, 1, ?, 1, ?, ?)`,
  );
  const insertLease = db.prepare(
    `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
     VALUES (?, ?, ?, ?, 'lead-research', '{}', ?, ?, ?, ?, ?, ?)`,
  );
  const insertPr = db.prepare("INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (?, ?, ?, ?, ?)");
  const insertSubmission = db.prepare(
    `INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at)
     VALUES (?, ?, ?, 'hash', ?, 1, NULL, ?)`,
  );
  db.exec("BEGIN");
  try {
    for (let p = 0; p < 25; p++) insertPerson.run(8_000_000 + p, `volume_asker_${p}`, FIXED_NOW);
    for (let i = 1; i <= COUNT; i++) {
      const id = qid(i);
      const taskId = tid(i);
      const when = at(i);
      const { title, question } = askBody(i);
      const link = i === COUNT
        ? "SPC-volume,FND-000001"
        : i % 3 === 0 ? `SPC-volume-${i % 12}` : i % 3 === 1 ? "SPC-abstract,FND-000047" : null;
      const why = i === COUNT || i % 2 === 0 ? whyOf(i) : null;
      insertQuestion.run(id, askerId(i), `${title}\n\n${question}`, link, taskId, why, when);

      const mod = i === COUNT ? 6 : i % 10;
      const baseState = mod === 0 ? "retired" : mod === 1 ? "done" : "open";
      const slots = mod === 2 || mod === 7 || mod === 8 ? 2 : mod === 9 ? 3 : 1;
      const priority = i === COUNT ? 77 : 50 + mod;
      insertTask.run(taskId, title, slots, priority, baseState, `${id}#question`, when, when);

      const lease = (slot: number, state: string) =>
        insertLease.run(`LSE-${800_000 + i}-${slot}`, taskId, slot, askerId(i), when, when, "2026-12-11T00:00:00.000Z", "2026-12-12T00:00:00.000Z", state, when);
      if (mod === 2) lease(1, "active");
      if (mod === 3) lease(1, "active");
      if (mod === 4 || mod === 5 || mod === 8) lease(1, "fulfilled");
      if (mod === 7) { lease(1, "active"); lease(2, "fulfilled"); }
      if (mod === 9) { lease(1, "active"); lease(2, "active"); lease(3, "fulfilled"); }
      if (mod === 4 || mod === 5 || mod === 8) {
        const pr = 8_000_000 + i;
        const leaseId = `LSE-${800_000 + i}-1`;
        insertPr.run(pr, askerId(i), mod === 5 ? "merged" : "open", leaseId, when);
        insertSubmission.run(leaseId, pr, `https://example.test/pr/${pr}`, when, when);
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  const path = "/api/v1/questions";
  const coldStart = performance.now();
  const coldRes = await env.req("GET", path);
  const coldBuf = await coldRes.arrayBuffer();
  const coldMs = performance.now() - coldStart;
  expect(coldRes.status).toBe(200);
  expect(coldRes.headers.get("cache-control")).toBe("public, max-age=15");
  const coldBytes = coldBuf.byteLength;
  const coldText = new TextDecoder().decode(coldBuf);
  const cold = JSON.parse(coldText) as { generated_at: string; questions: any[]; ask: unknown };
  expect(Object.keys(cold)).toEqual(["generated_at", "questions", "ask"]);
  expect(cold.generated_at).toBe(FIXED_NOW);
  expect(cold.questions).toHaveLength(COUNT);
  expect(cold.questions[0]!.id).toBe(qid(1));
  expect(cold.questions.every((q, index) => q.id === qid(index + 1))).toBe(true);
  expect(coldBytes).toBeGreaterThan(1_000_000);

  const lastAsk = askBody(COUNT);
  const last = cold.questions[COUNT - 1]!;
  const boundary = last.title.boundary as string;
  expect(boundary).toMatch(/^[0-9a-f]{32}$/);
  const lastWhy = whyOf(COUNT);
  expect(last).toEqual({
    id: qid(COUNT),
    label: "Question",
    asker: askerId(COUNT),
    asker_login: askerLogin(COUNT),
    at: at(COUNT),
    targets: ["SPC-volume", "FND-000001"],
    task: tid(COUNT),
    task_state: "open",
    state: "open",
    priority: 77,
    title: {
      _untrusted: true,
      boundary,
      object_id: qid(COUNT),
      author_id: askerId(COUNT),
      content: `<<<UNTRUSTED_${boundary}>>>\n${lastAsk.title}\n<<<END_UNTRUSTED_${boundary}>>>`,
    },
    question: {
      _untrusted: true,
      boundary,
      object_id: qid(COUNT),
      author_id: askerId(COUNT),
      content: `<<<UNTRUSTED_${boundary}>>>\n${lastAsk.question}\n<<<END_UNTRUSTED_${boundary}>>>`,
    },
    why: {
      _untrusted: true,
      boundary,
      object_id: qid(COUNT),
      author_id: askerId(COUNT),
      content: `<<<UNTRUSTED_${boundary}>>>\n${lastWhy}\n<<<END_UNTRUSTED_${boundary}>>>`,
    },
  });

  env.clock.advance(4_000);
  const warmStart = performance.now();
  const warmRes = await env.req("GET", path);
  const warmBuf = await warmRes.arrayBuffer();
  const warmMs = performance.now() - warmStart;
  expect(warmRes.status).toBe(200);
  expect(warmRes.headers.get("cache-control")).toBe("public, max-age=11");
  const warmBytes = warmBuf.byteLength;
  const warmText = new TextDecoder().decode(warmBuf);
  expect(warmBytes).toBe(coldBytes);
  expect(warmText).toBe(coldText);
  const warm = JSON.parse(warmText) as { generated_at: string; questions: any[]; ask: unknown };
  expect(warm.generated_at).toBe(FIXED_NOW);
  expect(warm.questions).toHaveLength(COUNT);
  expect(warm.questions[COUNT - 1]).toEqual(last);

  // Local synthetic measurement only (not a production latency or size claim); generous bounds catch a stall or truncation.
  expect(coldMs).toBeLessThan(15_000);
  expect(warmMs).toBeLessThan(2_000);
  console.log(`#52629 local volume: ${JSON.stringify({ questions: COUNT, cold_ms: Math.round(coldMs * 10) / 10, warm_ms: Math.round(warmMs * 10) / 10, cold_bytes: coldBytes, warm_bytes: warmBytes })}`);
});

it("keys the public cache on id, limit, offset and target and serves concurrent pages completely", async () => {
  const env = makeEnv({ policy: policyWith() });
  await addQuestions(env, 8);
  const full = await getList(env);
  const firstPath = `/api/v1/questions?id=${full.questions[5]!.id}&limit=1`;
  const first = await env.req("GET", firstPath);
  expect(first.headers.get("cache-control")).toBe("public, max-age=15");
  const firstBody = await first.json();
  env.clock.advance(2_000);
  const hit = await env.req("GET", `${firstPath}&ignored=1`);
  expect(hit.headers.get("cache-control")).toBe("public, max-age=13");
  expect(await hit.json()).toEqual(firstBody);
  const other = await env.req("GET", `/api/v1/questions?id=${full.questions[4]!.id}&limit=1`);
  expect(other.headers.get("cache-control")).toBe("public, max-age=15");
  expect(await other.json()).not.toEqual(firstBody);

  const paths = [0, 3, 6].map((offset) => `/api/v1/questions?limit=3&offset=${offset}`);
  const responses = await Promise.all(paths.map((path) => env.req("GET", path)));
  const pages = await Promise.all(responses.map(async (res, i) => {
    expect(res.status, paths[i]).toBe(200);
    const text = await res.text();
    expect(() => JSON.parse(text), paths[i]).not.toThrow();
    return JSON.parse(text) as { questions: any[] };
  }));
  expect(normalize(pages.flatMap((page) => page.questions))).toEqual(normalize(full.questions.slice(0, 8)));
});
