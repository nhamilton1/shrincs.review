// Bounded question reads: per-id JSON route, optional id filter and opt-in limit/offset pagination, with the
// unfiltered list contract unchanged. All IDs here are synthetic.
import { expect, it, vi } from "vitest";
import { QUESTIONS_PAGE_DEFAULT, QUESTIONS_PAGE_MAX } from "../src/http-community.ts";
import { questionViewsPage } from "../src/questions.ts";
import { POLICY, makeEnv, type TestEnv } from "./helpers.ts";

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
    expect(query).toMatch(/ORDER BY at, id\s+LIMIT [?:$][0-9]*\s+OFFSET [?:$][0-9]*/i);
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
