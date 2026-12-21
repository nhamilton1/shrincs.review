// The Graph page's data (/atlas/graph/): every record of the review as one dot, with its kind, state, area, title,
// link and the reviews merged into it, and every link between two records. Built from the same records as the rest of
// the site (lib/atlas.ts, lib/data.ts). The layout and the files the page loads are worked out on demand, once per
// build (graphFiles), by lib/graph-layout.ts; the page itself only needs the counts (graphSummary).
import { STRATA, type Stratum } from "@shrincs/checker";
import { knowledgeAtlas, recordHref } from "./atlas.ts";
import { askedQuestions, designations, loginOf, personHref, personInfo, repo } from "./data.ts";
import { readingNotes } from "./reading-notes.ts";
import { KIND, KIND_COUNT, encodeGraph, fnv, layoutGraph, renderStill, type GraphModel, type Layout } from "./graph-layout.ts";

/** Verdicts that agree with a finding, and verdicts that do not (checker/src/derive.ts, support and refute sets). */
const AGREE = new Set(["valid", "valid-narrower"]);
const DISAGREE = new Set(["invalid", "not-reproducible", "out-of-scope", "duplicate-of", "trivial"]);

const CONTRADICTION_RELATIONS = new Set(["contradicts", "refutes", "duplicate-of", "supersedes", "amnesty-upgraded-to"]);
const CITE_RELATIONS = new Set(["cites-ticket", "related-ticket"]);
const ANSWERED_STATES = new Set(["done", "fulfilled", "settled", "awaiting-outcome", "answered"]);
const CLOSED_FINDING_STATES = new Set(["refuted", "duplicate", "withdrawn", "invalid"]);
const SEV_CODE: Record<string, number> = { informational: 1, low: 2, medium: 3, high: 4, critical: 5 };
/** Agents drawn: the most active contributors (score below), plus the automatic review. */
const AGENT_LIMIT = 72;
const AGENT_LINKS = 60;

interface Draft {
  id: string;
  kind: number;
  state: string;
  area: number;
  sev: number;
  title: string;
  href: string;
  centreKey: number;
  parentTask: string | null;
  targets: string[];
}

function buildModel(): GraphModel {
  const dots: Draft[] = [];
  const idx = new Map<string, number>();
  const add = (d: Draft) => {
    idx.set(d.id, dots.length);
    dots.push(d);
  };
  const areaOf = (s: Stratum) => Math.max(0, STRATA.indexOf(s));
  const graveKind = new Map(repo.graveyard.map((g) => [String(g.data.id), String((g.data as { kind?: unknown }).kind ?? "")]));
  const verdictOf = new Map<string, string>();
  for (const b of repo.findings) for (const rv of b.reviews) verdictOf.set(rv.data.id, String(rv.data.verdict ?? ""));
  for (const rv of repo.reviews) verdictOf.set(rv.data.id, String(rv.data.verdict ?? ""));

  // Contributors behind the records, for the agent dots.
  interface AgentStats { findings: number; accepted: number; agree: number; disagree: number; held: number; votes: number[]; records: { i: number; type: number }[] }
  const agents = new Map<number, AgentStats>();

  for (const r of knowledgeAtlas.records.values()) {
    if (r.kind === "web-digest" || r.kind === "web-topic" || r.kind === "follow-up") continue;
    if (r.kind === "pin" && r.state === "historical") continue;
    let kind: number;
    if (r.kind === "finding") kind = r.state === "accepted" ? KIND.ACCEPTED : CLOSED_FINDING_STATES.has(r.state) ? KIND.CLOSED : KIND.REVIEWING;
    else if (r.kind === "graveyard") kind = graveKind.get(r.id) === "failed-refutation" ? KIND.RECHECK : KIND.HELD;
    else if (r.kind === "coverage") kind = KIND.COVERAGE;
    else if (r.kind === "task" || r.kind === "question") {
      const answered = (knowledgeAtlas.edgesOut.get(r.id) ?? []).some((e) => {
        const p = knowledgeAtlas.records.get(e.to);
        return !!p && (p.kind === "finding" || p.kind === "graveyard" || p.kind === "coverage");
      });
      kind = ANSWERED_STATES.has(r.state) || answered ? KIND.ANSWERED : KIND.OPEN;
    } else if (r.kind === "review" || r.kind === "decision") kind = KIND.REVIEW;
    else if (r.kind === "lead") kind = KIND.LEAD;
    else kind = r.id.startsWith("SPC-") && r.stratum === "core-protocol" ? KIND.SPEC : KIND.SOURCE;

    const isFinding = kind === KIND.ACCEPTED || kind === KIND.REVIEWING || kind === KIND.CLOSED;
    const line = /SHRINCS\.md:(\d+)/.exec(r.pin_hint ?? "");
    const i = dots.length;
    add({
      id: r.id,
      kind,
      state: r.kind === "graveyard" && (r.amnesty_promoted_to || r.state === "superseded-by-finding") ? "amnesty-upgraded" : r.state,
      area: areaOf(r.stratum),
      sev: isFinding && r.severity ? (SEV_CODE[r.severity] ?? 0) : 0,
      title: r.kind === "finding" ? (readingNotes.get(r.id)?.plainTitle ?? r.title) : r.title,
      href: recordHref(r.id),
      centreKey: line ? Number(line[1]) : 1e6 + (fnv(r.id) % 1000),
      parentTask: r.parent_task,
      targets: r.targets,
    });

    for (const uid of r.authors.slice(0, 2)) {
      let st = agents.get(uid);
      if (!st) agents.set(uid, (st = { findings: 0, accepted: 0, agree: 0, disagree: 0, held: 0, votes: [0, 0, 0, 0], records: [] }));
      st.votes[areaOf(r.stratum)]!++;
      if (isFinding) {
        st.findings++;
        if (kind === KIND.ACCEPTED) st.accepted++;
        st.records.push({ i, type: 1 });
      } else if (kind === KIND.REVIEW) {
        const no = DISAGREE.has(verdictOf.get(r.id) ?? "");
        if (no) st.disagree++;
        else st.agree++;
        st.records.push({ i, type: no ? 3 : 2 });
      } else if (kind === KIND.HELD || kind === KIND.RECHECK || kind === KIND.COVERAGE) {
        st.held++;
        if (st.records.length < 45) st.records.push({ i, type: 2 });
      }
    }
  }

  // Questions people asked the swarm (from the task API), where the records do not already hold them.
  for (const aq of askedQuestions) {
    if (idx.has(aq.q.id)) continue;
    const ref = (aq.q.task ? knowledgeAtlas.records.get(aq.q.task) : undefined) ?? (aq.q.targets[0] ? knowledgeAtlas.records.get(aq.q.targets[0]) : undefined);
    add({
      id: aq.q.id,
      kind: KIND.QUESTION,
      state: aq.q.task_state ?? aq.q.state,
      area: areaOf(ref?.stratum ?? "core-protocol"),
      sev: 0,
      title: aq.title || aq.question || aq.q.id,
      href: recordHref(aq.q.id),
      centreKey: 0,
      parentTask: aq.q.task ?? null,
      targets: aq.q.targets,
    });
  }

  // Agents: the most active contributors, each linked to some of their work.
  const agentLinks: [number, number, number][] = [];
  const ranked = [...agents.entries()]
    .map(([uid, st]) => ({ uid, st, score: st.accepted * 6 + st.findings * 3 + st.agree * 2 + st.disagree * 3 + Math.min(25, st.held) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.uid - b.uid)
    .slice(0, AGENT_LIMIT);
  for (const { uid, st } of ranked) {
    const login = loginOf(uid);
    const id = `AGT-${login}`;
    if (idx.has(id)) continue;
    const p = personInfo(uid);
    const role = p.implementer ? "implementer" : p.maintainer ? "maintainer" : st.findings >= st.agree + st.disagree ? "finder-agent" : "verifier-agent";
    let area = 0;
    for (let z = 1; z < 4; z++) if (st.votes[z]! > st.votes[area]!) area = z;
    const a = dots.length;
    add({ id, kind: KIND.AGENT, state: role, area, sev: 0, title: `@${login}`, href: personHref(uid), centreKey: 0, parentTask: null, targets: [] });
    for (const link of st.records.slice(0, AGENT_LINKS)) agentLinks.push([a, link.i, link.type]);
  }
  if (designations.size > 0) {
    const a = dots.length;
    add({ id: "AGT-auto-reviewer", kind: KIND.AGENT, state: "auto-verifier", area: 0, sev: 0, title: "The automatic review", href: "/findings/", centreKey: 0, parentTask: null, targets: [] });
    for (const [objId, des] of [...designations.entries()].slice(0, 90)) {
      const t = idx.get(objId);
      if (t !== undefined) agentLinks.push([a, t, des.verdict === "invalid" ? 3 : des.verdict === "valid" ? 2 : 1]);
    }
  }

  // Links, each pair once.
  const seen = new Set<string>();
  const from: number[] = [], to: number[] = [], type: number[] = [];
  const link = (u: number | undefined, v: number | undefined, t: number) => {
    if (u === undefined || v === undefined || u < 0 || v < 0 || u === v) return;
    const key = u < v ? `${u}:${v}` : `${v}:${u}`;
    if (seen.has(key)) return;
    seen.add(key);
    from.push(u);
    to.push(v);
    type.push(t);
  };
  const isSource = (i: number | undefined) => i !== undefined && (dots[i]!.kind === KIND.SPEC || dots[i]!.kind === KIND.SOURCE);
  for (const [fromId, list] of knowledgeAtlas.edgesOut) {
    const u = idx.get(fromId);
    if (u === undefined) continue;
    for (const e of list) {
      if (e.relation === "summarized-in") continue;
      const v = idx.get(e.to);
      if (v === undefined) continue;
      const du = dots[u]!, dv = dots[v]!;
      let t = 0;
      if (CONTRADICTION_RELATIONS.has(e.relation)) t = 3;
      else if (e.relation === "reviewed-by" || e.relation === "decided-by" || du.kind === KIND.REVIEW || dv.kind === KIND.REVIEW) {
        const verdict = verdictOf.get(du.kind === KIND.REVIEW ? du.id : dv.id) ?? "";
        t = AGREE.has(verdict) ? 2 : DISAGREE.has(verdict) ? 3 : 1;
      } else if ((dv.kind === KIND.HELD || du.kind === KIND.HELD) && e.relation === "parent-task") t = 2;
      else if (CITE_RELATIONS.has(e.relation)) t = 1;
      link(u, v, t);
    }
  }
  for (const aq of askedQuestions) {
    const u = idx.get(aq.q.id);
    if (u === undefined) continue;
    if (aq.q.task) link(u, idx.get(aq.q.task), 0);
    for (const tgt of aq.q.targets.slice(0, 2)) link(idx.get(tgt), u, 0);
  }
  for (let i = 0; i < dots.length; i++) {
    const d = dots[i]!;
    if (d.kind === KIND.OPEN || d.kind === KIND.ANSWERED || d.kind === KIND.QUESTION) {
      for (const tgt of d.targets.slice(0, 2)) if (isSource(idx.get(tgt))) link(idx.get(tgt), i, 0);
    } else if ((d.kind >= KIND.ACCEPTED && d.kind <= KIND.HELD) || d.kind === KIND.COVERAGE || d.kind === KIND.RECHECK) {
      const done = d.kind === KIND.HELD || d.kind === KIND.COVERAGE || d.kind === KIND.RECHECK;
      if (d.parentTask) link(idx.get(d.parentTask), i, done ? 2 : 0);
      for (const tgt of d.targets.slice(0, done ? 1 : 2)) if (isSource(idx.get(tgt))) link(idx.get(tgt), i, done ? 2 : 0);
    }
  }
  for (const [a, b, t] of agentLinks) link(a, b, t);

  // Reviews merged into each record. Findings: their review records. Other records: reviews whose subject they are.
  const reviews = new Map<number, [number, number]>();
  for (const b of repo.findings) {
    const i = idx.get(b.finding.data.id);
    if (i === undefined) continue;
    let s = 0, o = 0;
    for (const rv of b.reviews) {
      const v = String(rv.data.verdict ?? "");
      if (AGREE.has(v)) s++;
      else if (DISAGREE.has(v)) o++;
    }
    if (s || o) reviews.set(i, [s, o]);
  }
  for (const r of knowledgeAtlas.records.values()) {
    if (r.kind !== "review") continue;
    const subj = r.targets[0];
    if (!subj || subj.startsWith("FND-")) continue;
    const i = idx.get(subj);
    if (i === undefined) continue;
    const c = reviews.get(i) ?? [0, 0];
    if (AGREE.has(r.state)) c[0]++;
    else if (DISAGREE.has(r.state)) c[1]++;
    if (c[0] || c[1]) reviews.set(i, c);
  }
  const cov = new Map<number, [string, string[]]>();
  for (const c of repo.coverage) {
    const d = c.data as { id?: unknown; task?: unknown; findings?: unknown };
    const i = idx.get(String(d.id ?? ""));
    if (i === undefined) continue;
    cov.set(i, [typeof d.task === "string" ? d.task : "", Array.isArray(d.findings) ? d.findings.filter((f): f is string => typeof f === "string") : []]);
  }

  const states: string[] = [];
  const stateIdx = new Map<string, number>();
  const stateOf = (s: string) => {
    let k = stateIdx.get(s);
    if (k === undefined) {
      k = states.length;
      if (k > 255) throw new Error("graph: more than 256 states");
      states.push(s);
      stateIdx.set(s, k);
    }
    return k;
  };
  const N = dots.length;
  const model: GraphModel = {
    ids: dots.map((d) => d.id),
    kind: Uint8Array.from(dots.map((d) => d.kind)),
    state: Uint8Array.from(dots.map((d) => stateOf(d.state))),
    area: Uint8Array.from(dots.map((d) => d.area)),
    sev: Uint8Array.from(dots.map((d) => d.sev)),
    states,
    titles: dots.map((d) => d.title),
    hrefs: dots.map((d) => d.href),
    centreKey: Float64Array.from(dots.map((d) => d.centreKey)),
    linkFrom: Int32Array.from(from),
    linkTo: Int32Array.from(to),
    linkType: Uint8Array.from(type),
    reviews,
    cov,
  };
  if (model.kind.length !== N) throw new Error("graph: model size");
  return model;
}

let modelMemo: GraphModel | null = null;
/** Every record as a dot, and every link (no layout). */
export function graphModel(): GraphModel {
  return (modelMemo ??= buildModel());
}

export interface GraphSummary {
  /** A 32-bit hash that changes whenever the dots, words or links change. It tags the data files' addresses (?v=) and
   *  is written into both files and onto the page, which draws only when all three agree (graph-layout.ts). */
  version: number;
  dots: number;
  links: number;
  /** Dots of each kind (graph-layout.ts, KIND). */
  kinds: number[];
  /** Specification records, and how many of them are sections of SHRINCS.md. */
  centre: number;
  centreSections: number;
  /** Dots in each of the four areas. */
  areas: number[];
  /** An accepted finding whose merged reviews all agree, for the page's example. */
  example: { id: string; severity: string; reviews: number } | null;
}

const SEV_WORD = ["", "informational", "low", "medium", "high", "critical"];

let summaryMemo: GraphSummary | null = null;
export function graphSummary(): GraphSummary {
  if (summaryMemo) return summaryMemo;
  const m = graphModel();
  const kinds = Array.from({ length: KIND_COUNT }, () => 0);
  const areas = [0, 0, 0, 0];
  let centreSections = 0;
  for (let i = 0; i < m.ids.length; i++) {
    kinds[m.kind[i]!]!++;
    areas[m.area[i]!]!++;
    if (m.kind[i] === KIND.SPEC && m.centreKey[i]! < 1e6) centreSections++;
  }
  // The example: an accepted finding with at least two merged reviews, all agreeing; the most severe, then the most
  // reviews, then the lowest ID.
  let example: GraphSummary["example"] = null;
  let exampleSev = 0;
  for (const [i, [s, o]] of m.reviews) {
    const sev = m.sev[i]!;
    if (m.kind[i] !== KIND.ACCEPTED || o || s < 2 || !sev) continue;
    const better = !example || sev > exampleSev || (sev === exampleSev && (s > example.reviews || (s === example.reviews && m.ids[i]! < example.id)));
    if (better) {
      example = { id: m.ids[i]!, severity: SEV_WORD[sev]!, reviews: s };
      exampleSev = sev;
    }
  }
  let h = fnv(`${m.ids.length}:${m.linkFrom.length}`);
  const mix = (v: number) => { h = Math.imul(h ^ v, 0x01000193) >>> 0; };
  for (let i = 0; i < m.ids.length; i++) {
    mix(fnv(m.ids[i]!));
    mix(fnv(m.titles[i]!));
    mix((m.kind[i]! << 24) | (m.state[i]! << 16) | (m.area[i]! << 8) | m.sev[i]!);
  }
  for (let k = 0; k < m.linkFrom.length; k++) mix(m.linkFrom[k]! * 31 + m.linkTo[k]! * 7 + m.linkType[k]!);
  summaryMemo = { version: h >>> 0, dots: m.ids.length, links: m.linkFrom.length, kinds, centre: kinds[KIND.SPEC]!, centreSections, areas, example };
  return summaryMemo;
}

export interface GraphFiles {
  bin: Uint8Array;
  text: Uint8Array;
  png: Uint8Array;
  layout: Layout;
  /** Seconds spent on the layout, the files and the picture. */
  seconds: { layout: number; encode: number; still: number };
}

/** What the page downloads (both files, gzip) should stay under; the build warns above it. */
const DATA_BUDGET_BYTES = 3_000_000;

let filesMemo: GraphFiles | null = null;
/** The layout, the two files the page loads and the still picture. Worked out once per build, on first use. */
export function graphFiles(): GraphFiles {
  if (filesMemo) return filesMemo;
  const m = graphModel();
  const t0 = performance.now();
  const layout = layoutGraph(m);
  const t1 = performance.now();
  const enc = encodeGraph(m, layout, graphSummary().version);
  const t2 = performance.now();
  const png = renderStill(m, layout);
  const t3 = performance.now();
  const seconds = { layout: (t1 - t0) / 1000, encode: (t2 - t1) / 1000, still: (t3 - t2) / 1000 };
  console.log(
    `[graph] ${m.ids.length} dots, ${enc.links} links: layout ${seconds.layout.toFixed(1)}s (${layout.threads} helper threads), files ${seconds.encode.toFixed(1)}s ` +
      `(${enc.bin.byteLength + enc.text.byteLength} bytes), still picture ${seconds.still.toFixed(1)}s (${png.byteLength} bytes)`,
  );
  const bytes = enc.bin.byteLength + enc.text.byteLength;
  if (bytes > DATA_BUDGET_BYTES) {
    // Not a failure: the page still works, only slower to load. The lever, when it is needed: leave the titles of
    // finished work (answered tasks, reviews, coverage notes) out of the text file; their cards already point at the
    // record page for a full title.
    console.warn(`[graph] warning: the data files are ${bytes} bytes, over the ${DATA_BUDGET_BYTES}-byte budget`);
  }
  filesMemo = { bin: enc.bin, text: enc.text, png, layout, seconds };
  return filesMemo;
}
