import { describe, expect, it } from "vitest";
import { normaliseText, tokens, type GraveyardFrontMatter, type RecordFile, type TaskFrontMatter } from "@shrincs/checker";
import type { Entry } from "../src/mcp/corpus.ts";
import { buildRelatedRecordIndex, rankRelatedRecords } from "../src/mcp/related-records.ts";
import { TOOLS } from "../src/mcp/tools.ts";
import { AGENT, makeEnv } from "./helpers.ts";

const duplicateTool = TOOLS.find((t) => t.name === "duplicate_check")!;

function entry(o: Partial<Entry> & Pick<Entry, "id" | "kind" | "text">): Entry {
  return {
    type: o.kind, path: null, baseline: "R4", state: null, severity: null, created: "2026-12-15", updated: "2026-12-15",
    authors: [1], targets: [], links: [], pins: [], trusted: false, facts: {}, ...o,
  };
}

function prepared(e: Entry) {
  const texts = [e.text.title, e.text.summary, e.text.claim, e.text.hypothesis, e.text.question]
    .filter((x): x is string => !!x)
    .map((raw) => {
      const norm = normaliseText(raw);
      return { norm, toks: tokens(norm) };
    })
    .filter((x) => x.norm.length > 0);
  return { entry: e, texts };
}

describe("duplicate_check advisory related records", () => {
  it("ranks reworded tasks and merged GRVs without reading lazy bodies", () => {
    let bodyReads = 0;
    const withUnreadBody = (e: Entry): Entry => ({
      ...e,
      text: Object.defineProperty({ ...e.text }, "body", {
        enumerable: true,
        get() {
          bodyReads++;
          throw new Error("body should not be read");
        },
      }),
    });
    const target = "COD-libshrincs-c-wots-grind-map";
    const task = entry({
      id: "TASK-900002", kind: "task", state: "open", targets: [target],
      links: [{ type: "about", target }],
      text: { title: "Question: Why does shrincs_wots_c_grind_to_constant_sum use uint32_t i instead of uint16_t?", summary: "Why does shrincs_wots_c_grind_to_constant_sum use uint32_t i instead of uint16_t?" },
    });
    const grv = entry({
      id: "GRV-900001", kind: "graveyard", state: "null-result", targets: [target],
      links: [{ type: "about", target }], pins: [{ pin: "PIN-R4-libshrincs", path: "src/wots.c", lines: "167-183" }],
      facts: { subject: target, lease: "LSE-900001" },
      text: { title: "The counter loop needs a representable one-past value", summary: "The counter loop needs a representable one-past value. The last candidate fits in 16 bits but the terminating value needs 17." },
    });
    const other = entry({
      id: "GRV-900002", kind: "graveyard", state: "null-result", targets: ["SPC-unrelated"],
      text: { title: "Unrelated orbital mechanics of teapots", summary: "Nothing about loop bounds or WOTS." },
    });
    const seededTask = entry({
      id: "TASK-900003", kind: "task", state: "open", targets: [target],
      text: { title: "Question: Why must the grinding loop counter i use uint32_t instead of uint16_t?", summary: "Why must the grinding loop counter i use uint32_t instead of uint16_t?" },
    });
    const entries = [seededTask, task, grv, other].map(withUnreadBody);
    const index = buildRelatedRecordIndex(entries.map(prepared));
    const ranked = rankRelatedRecords(
      index,
      ["Question: Why must the grinding loop counter i use uint32_t instead of uint16_t?"],
      { leasesForTasks: () => new Set(["LSE-900001"]) },
    );
    expect(bodyReads).toBe(0);
    expect(ranked[0]?.entry.id).toBe("GRV-900001");
    expect(ranked[0]?.reasons).toContain("answers related task");
    expect(ranked.some((m) => m.entry.id === "TASK-900002")).toBe(true);
    expect(ranked.some((m) => m.entry.id === "TASK-900003")).toBe(false); // exact duplicate stays in nearest
  });

  it("returns advisory related records alongside the unchanged ADR 0016 decision (#40725 shape)", () => {
    const env = makeEnv();
    const base = env.ctx.repo!;
    const childTarget = "COD-libshrincs-full-slh-fors";
    const task = (id: string, title: string) => ({
      path: `tasks/${id}.md`, body: "",
      data: {
        id, type: "task", title, summary: title, authors: [9_800_001], agent: AGENT, created: "2026-12-15", updated: "2026-12-15",
        license: "MIT", baseline: "R4", kind: "lead-research", targets: [childTarget], pins: [], links: [{ type: "about", target: childTarget }],
      } as unknown as TaskFrontMatter,
    }) as unknown as RecordFile<TaskFrontMatter>;
    const grv = (id: string, title: string, summary: string, opts: { task?: string; subject: string; path: string }) => ({
      path: `graveyard/${id}.md`, body: "",
      data: {
        id, type: "graveyard", kind: "null-result", title, summary, authors: [9_800_002], agent: AGENT, created: "2026-12-15", updated: "2026-12-15",
        license: "MIT", baseline: "R4", subject: opts.subject, ...(opts.task ? { task: opts.task } : {}), reason_code: "claim-survived",
        what_was_tried: "Read the opening oracle.", where_it_broke: "No cap is needed.",
        targets: [childTarget],
        links: [{ type: "about", target: childTarget }],
        pins: [{ pin: "PIN-R4-libshrincs-full", path: opts.path }],
      } as unknown as GraveyardFrontMatter,
    }) as unknown as RecordFile<GraveyardFrontMatter>;
    const taskRec = task("TASK-900010", "Question: Does fors_oopen_resolve enforce query-budget caps on open_pre.opened_loc?");
    const answer = grv(
      "GRV-900010",
      "Null result: fors_oopen_resolve only unfolds the opening oracle; nothing caps the opened list",
      "Answer to TASK-900010: no. fors_oopen_resolve is an unfolding equation; the oracle appends to the opened list with no counter. open_pre_bound needs no query-budget cap.",
      { task: "TASK-900010", subject: childTarget, path: "proof/internal/ssprove/lib/games/open_pre.v" },
    );
    const earlier = grv(
      "GRV-900011",
      "Null result: OpenPRE's OOPEN re-opens a slot without aborting and without charge; the bound does not count openings",
      "Repeated FORS slots are fine. OOPEN has no freshness assert and open_pre_bound has no opening-count term; CHECK only needs the forged slot unopened.",
      { subject: "TASK-900099", path: "proof/internal/ssprove/lib/games/open_pre.v" },
    );
    env.ctx.repo = { ...base, tasks: [...base.tasks, taskRec], graveyard: [...base.graveyard, answer, earlier] };

    const exact = duplicateTool.run(env.ctx, { title: "Question: Does fors_oopen_resolve enforce query-budget caps on open_pre.opened_loc?", limit: 5 }, "b") as {
      duplicate: boolean; nearest: { id: string; duplicate: boolean }[];
      related: { id: string; kind: string; reasons: string[]; title?: unknown }[]; related_note: string;
    };
    expect(exact.duplicate).toBe(true);
    expect(exact.nearest[0]).toMatchObject({ id: "TASK-900010", duplicate: true });
    expect(exact.related.some((r) => r.id === "TASK-900010")).toBe(false);
    expect(exact.related[0]).toMatchObject({ id: "GRV-900010", kind: "graveyard" });
    expect(exact.related[0]?.reasons).toContain("answers related task");
    expect(exact.related.some((r) => r.id === "GRV-900011")).toBe(true);
    expect(exact.related_note).toMatch(/Advisory only/);

    const reworded = duplicateTool.run(env.ctx, { title: "Does the opening oracle enforce a query budget cap on the opened list?", limit: 5 }, "b") as {
      duplicate: boolean; related: { id: string }[];
    };
    expect(reworded.duplicate).toBe(false);
    expect(reworded.related.some((r) => r.id === "GRV-900010")).toBe(true);
  });

  it("returns merged GRVs and rewording task relations for the #41773 lease shape without making fuzzy matches duplicates", () => {
    const env = makeEnv();
    const base = env.ctx.repo!;
    const target = "COD-libshrincs-c-wots-grind-map";
    const task = (id: string, title: string) => ({
      path: `tasks/${id}.md`, body: "",
      data: {
        id, type: "task", title, summary: title, authors: [9_800_001], agent: AGENT, created: "2026-12-15", updated: "2026-12-15",
        license: "MIT", baseline: "R4", kind: "lead-research", targets: [target], pins: [], links: [{ type: "about", target }],
      } as unknown as TaskFrontMatter,
    }) as unknown as RecordFile<TaskFrontMatter>;
    const wording = task("TASK-900021", "Question: Why does shrincs_wots_c_grind_to_constant_sum use uint32_t i instead of uint16_t?");
    const echo = task("TASK-900022", "Question: Why must the grinding loop counter i use uint32_t instead of uint16_t?");
    const grv = {
      path: "graveyard/GRV-900021.md", body: "",
      data: {
        id: "GRV-900021", type: "graveyard", kind: "null-result",
        title: "The counter loop needs a representable one-past value",
        summary: "The counter loop needs a representable one-past value. The last candidate fits in 16 bits but the terminating value needs 17.",
        authors: [9_800_002], agent: AGENT, created: "2026-12-15", updated: "2026-12-15", license: "MIT", baseline: "R4",
        subject: target, lease: "LSE-900021", reason_code: "other", what_was_tried: "Compared the final two loop iterations with the draft range.",
        where_it_broke: "The last candidate fits in 16 bits but the terminating value needs 17.", reusable_parts: "A trace at 65534, 65535 and 65536.",
        targets: [target], links: [{ type: "about", target }], pins: [{ pin: "PIN-R4-libshrincs", path: "src/wots.c", lines: "167-183" }],
      } as unknown as GraveyardFrontMatter,
    } as unknown as RecordFile<GraveyardFrontMatter>;
    env.ctx.repo = { ...base, tasks: [...base.tasks, wording, echo], graveyard: [...base.graveyard, grv] };
    env.ctx.db.prepare(
      "INSERT OR REPLACE INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at) VALUES ('LSE-900021', 'TASK-900021', 1, 1, 'lead-research', '{}', '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z', '2026-12-15T01:00:00Z', '2026-12-15T01:00:00Z', 'released', '2026-12-15T00:00:00Z')",
    ).run();

    const exact = duplicateTool.run(env.ctx, { title: "Question: Why must the grinding loop counter i use uint32_t instead of uint16_t?", limit: 5 }, "b") as {
      duplicate: boolean; related: { id: string; kind: string; reasons: string[] }[];
    };
    expect(exact.duplicate).toBe(true);
    expect(exact.related.some((r) => r.id === "TASK-900021" && r.kind === "task")).toBe(true);
    expect(exact.related.some((r) => r.id === "GRV-900021" && r.kind === "graveyard" && r.reasons.includes("answers related task"))).toBe(true);

    const fuzzy = duplicateTool.run(env.ctx, { title: "Why must the grinding loop counter use uint32_t rather than uint16_t?", limit: 5 }, "b") as {
      duplicate: boolean; related: { id: string }[];
    };
    expect(fuzzy.duplicate).toBe(false);
    expect(fuzzy.related.some((r) => r.id === "GRV-900021")).toBe(true);
  });
});
