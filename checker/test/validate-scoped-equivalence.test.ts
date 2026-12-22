// Differential equivalence: scoped validateContent (+ BaseValidationIndex, sequential advances)
// must equal full validateContent filtered to onlyPaths plus FOLLOW_UP_TREE_RULES.
import { describe, expect, it } from "vitest";
import {
  advanceBaseValidationIndex, buildBaseValidationIndex, compareGraphOrder, compareWalkPath,
} from "../src/base-validation-index.ts";
import { FOLLOW_UP_TREE_RULES, matchEarlier, matchOpenWork } from "../src/follow-ups.ts";
import type {
  CommonFrontMatter, FindingBundle, FollowUp, GraveyardFrontMatter,
  LeadFrontMatter, PinFrontMatter, RecordFile, RepoContent, TaskFrontMatter,
} from "../src/model.ts";
import type { Policy } from "../src/policy.ts";
import { validateContent, validateContentInParallel, type ValidateOptions } from "../src/validate.ts";
import {
  agent, bundle, common, conRec, decisionRec, emptyRepo, findingData, pinRec, policy as realPolicy,
  rec, reviewRec, spcRec,
} from "./fixtures.ts";

const followUp = (n: number, extra: Partial<FollowUp> = {}): FollowUp => ({
  title: `Question ${n}: does counter step ${n} stay unique after restore?`,
  question: `How does restore path ${n} affect the counter state?`,
  why: "Outside this lease.",
  targets: ["SPC-root"],
  ...extra,
});

function normalizeRepo(repo: RepoContent): RepoContent {
  const byPath = <T extends RecordFile<unknown>>(list: T[]) => [...list].sort((a, b) => compareWalkPath(a.path, b.path));
  const findings = [...repo.findings].sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0)).map((b) => ({
    ...b,
    reviews: byPath(b.reviews),
    decisions: byPath(b.decisions),
  }));
  const sorted = {
    ...repo,
    pins: byPath(repo.pins),
    tasks: byPath(repo.tasks),
    findings,
    reviews: byPath(repo.reviews),
    decisions: byPath(repo.decisions),
    leads: byPath(repo.leads),
    graveyard: byPath(repo.graveyard),
    nodes: [...repo.nodes].sort((a, b) => compareGraphOrder(a.path, b.path)),
    coverage: byPath(repo.coverage),
    people: byPath(repo.people),
  };
  // Keep FindingBundle finding paths coherent with sorted bundles.
  return sorted as RepoContent;
}

function flattenRepo(repo: RepoContent): Map<string, string> {
  const out = new Map<string, string>();
  const put = (path: string, value: unknown) => out.set(path, JSON.stringify(value));
  for (const p of repo.pins) put(p.path, { d: p.data, b: p.body });
  for (const t of repo.tasks) put(t.path, { d: t.data, b: t.body });
  for (const b of repo.findings) {
    put(b.finding.path, { d: b.finding.data, b: b.finding.body });
    for (const r of b.reviews) put(r.path, { d: r.data, b: r.body });
    for (const d of b.decisions) put(d.path, { d: d.data, b: d.body });
    if (b.withdrawal) put(b.withdrawal.path, { d: b.withdrawal.data, b: b.withdrawal.body });
    for (const e of b.evidence) out.set(e, `evidence:${e}`);
    const ext = b as FindingBundle & { witnessRaw?: string; witnessReadError?: string };
    if (ext.witnessRaw !== undefined) out.set(`${b.dir}/evidence/witness.json`, `raw:${ext.witnessRaw}`);
    if (ext.witnessReadError !== undefined) out.set(`${b.dir}/evidence/witness.json`, `err:${ext.witnessReadError}`);
  }
  for (const r of repo.reviews) put(r.path, { d: r.data, b: r.body });
  for (const d of repo.decisions) put(d.path, { d: d.data, b: d.body });
  for (const l of repo.leads) put(l.path, { d: l.data, b: l.body });
  for (const g of repo.graveyard) put(g.path, { d: g.data, b: g.body });
  for (const n of repo.nodes) put(n.path, { d: n.data, b: n.body });
  for (const c of repo.coverage) put(c.path, { d: c.data, b: c.body });
  for (const p of repo.people) put(p.path, { d: p.data, b: p.body });
  put("baseline/CURRENT", repo.baselineCurrent);
  put("governance", repo.governance);
  put("campaigns", repo.campaigns ?? []);
  return out;
}

function nodePaths(repo: RepoContent): Set<string> {
  return new Set(flattenRepo(repo).keys());
}

function diffPaths(base: RepoContent, head: RepoContent): { all: Set<string>; addedOrModified: Set<string>; deleted: Set<string>; present: Set<string> } {
  const a = flattenRepo(base);
  const b = flattenRepo(head);
  const all = new Set<string>();
  const addedOrModified = new Set<string>();
  const deleted = new Set<string>();
  for (const p of new Set([...a.keys(), ...b.keys()])) {
    if (a.get(p) !== b.get(p)) {
      all.add(p);
      if (b.has(p)) addedOrModified.add(p);
      else deleted.add(p);
    }
  }
  return { all, addedOrModified, deleted, present: nodePaths(head) };
}

function runModes(base: RepoContent, head: RepoContent, opts: Omit<ValidateOptions, "onlyPaths" | "baseIndex" | "deltaPaths"> = {}, paths?: ReadonlySet<string>, policy: Policy = realPolicy) {
  const nb = normalizeRepo(base);
  const nh = normalizeRepo(head);
  const diff = diffPaths(nb, nh);
  const onlyPaths = paths ?? new Set([...diff.addedOrModified].filter((p) => diff.present.has(p)));
  const fullOpts: ValidateOptions = { ...opts, onlyPaths: undefined };
  const reference = validateContent(nh, policy, fullOpts).filter((i) => onlyPaths.has(i.path) || FOLLOW_UP_TREE_RULES.has(i.rule));
  const scopedNoBase = validateContent(nh, policy, { ...opts, onlyPaths });
  const baseIndex = buildBaseValidationIndex(nb, policy);
  const scopedWithBase = validateContent(nh, policy, { ...opts, onlyPaths, baseIndex, deltaPaths: diff.all });
  expect(scopedNoBase, "scoped no baseIndex").toEqual(reference);
  expect(scopedWithBase, "scoped with baseIndex").toEqual(reference);
  return { reference, diff, onlyPaths, baseIndex, scopedNoBase, scopedWithBase };
}

function baseRepo(extra: Partial<RepoContent> = {}): RepoContent {
  return emptyRepo({
    pins: [pinRec()],
    nodes: [spcRec("root")],
    governance: {
      maintainers: [{ id: 99, login: "maint", since: "2026-01-01", reason: "seed", granted_by: "seed" }],
      badges: [], exceptions: [], conflicts: [],
    },
    ...extra,
  });
}

const oldAgent = agent();
const newAgent = { ...agent(), protocol_version: "0.3.7", guardrail_encountered: false };

describe("scoped validateContent equivalence", () => {
  it("matches for a new finding with receipts, witness, subagent and operator review", () => {
    const base = baseRepo({
      findings: [bundle(findingData("FND-000001", { created: "2026-12-01", agent: oldAgent }))],
    });
    const validWitness = JSON.stringify({
      schema: "shrincs-witness/1", kind: "python", entry: "demo.py", pins: ["PIN-R0-bip"], expected_exit: 0, timeout_sec: 10,
    });
    const badWitness = "{not json";
    const goodFinding = findingData("FND-000002", {
      created: "2026-12-10",
      agent: { ...agent(), protocol_version: "0.3.5", operator_reviewed: false, guardrail_encountered: false, subagents: [{ model: "model-z" }] },
      claimed_severity: "high",
      evidence_receipts: [{ claim: "c", pin_index: 0, method: "source", result: "supports", limitations: "l", evidence_path: "findings/FND-000002/evidence/missing.txt" }],
      follow_ups: [followUp(1)],
    });
    const b2: FindingBundle = {
      ...bundle(goodFinding),
      evidence: ["findings/FND-000002/evidence/witness.json", "findings/FND-000002/evidence/demo.py"],
      witnessRaw: validWitness,
    };
    const b3: FindingBundle = {
      ...bundle(findingData("FND-000003", { created: "2026-12-10", agent: newAgent })),
      evidence: ["findings/FND-000003/evidence/witness.json"],
      witnessRaw: badWitness,
    };
    const head: RepoContent = {
      ...base,
      findings: [...base.findings, b2, b3],
      governance: {
        ...base.governance,
        exceptions: [{ id: 1, login: "u1", tier: "T2", reason: "x", issue: 1, granted_by: "maint", granted_at: "2026-12-01", expires: "2026-12-20" }],
      },
    };
    const opts = { now: new Date("2026-12-20T00:00:00Z") };
    const result = runModes(base, head, opts);
    expect(result.reference.some((i) => i.rule === "receipt.missing-file")).toBe(true);
    expect(result.reference.some((i) => i.rule === "finding.operator-review")).toBe(true);
    expect(result.reference.some((i) => i.rule === "agent.subagent-undescribed")).toBe(true);
    expect(result.reference.some((i) => i.path.endsWith("witness.json"))).toBe(true);
    // Explicit clock boundary: the exception is expired on 2026-12-20, active on 2026-12-19.
    const before = runModes(base, head, { ...opts, now: new Date("2026-12-19T00:00:00Z") });
    expect(before.reference.some((i) => i.rule === "finding.operator-review")).toBe(false);
  });

  it("matches duplicate IDs on prior vs later base nodes", () => {
    const base = baseRepo({
      tasks: [rec("tasks/TASK-000001.md", { ...common("TASK-000001", "task"), kind: "area-review", skill_track: "general", min_tier: "T1", priority: 10, slots: 1, points_basis: "by-outcome", source: "maintainer", created_by_pr: "x", links: [{ type: "about", target: "SPC-root" }] } as unknown as TaskFrontMatter)],
    });
    // Duplicate a later-in-graph-order task with a pin (pins are earlier).
    const dupLater = pinRec("dup", { id: "TASK-000001" } as Partial<PinFrontMatter>);
    const head1: RepoContent = { ...base, pins: [...base.pins, dupLater] };
    const r1 = runModes(base, head1);
    expect(r1.reference.some((i) => i.rule === "id.duplicate")).toBe(false);
    // Duplicate an earlier pin with a task (tasks come after pins).
    const dupEarlier = rec("tasks/TASK-000002.md", {
      ...common("PIN-R0-bip", "task"), kind: "area-review", skill_track: "general", min_tier: "T1", priority: 10, slots: 1,
      points_basis: "by-outcome", source: "maintainer", created_by_pr: "x", links: [{ type: "about", target: "SPC-root" }],
    } as unknown as TaskFrontMatter);
    const head2: RepoContent = { ...base, tasks: [...base.tasks, dupEarlier] };
    const r2 = runModes(base, head2);
    expect(r2.reference.some((i) => i.rule === "id.duplicate" && i.path === "tasks/TASK-000002.md")).toBe(true);
  });

  it("matches pins and links (including cycles and required incoming links)", () => {
    const base = baseRepo({
      nodes: [
        spcRec("root"),
        conRec("a", { links: [{ type: "depends-on", target: "CON-b" }, { type: "part-of", target: "PIN-R0-bip" }], baseline: "R0" }),
        conRec("b", { links: [{ type: "depends-on", target: "CON-c" }] }),
        conRec("c", { links: [] }),
        rec("proofs/registry/PRF-000001.md", { ...common("PRF-000001", "proof"), links: [{ type: "proved-by", target: "SPC-root" }] } as unknown as CommonFrontMatter),
      ],
    });
    const head: RepoContent = {
      ...base,
      nodes: [
        ...base.nodes.map((n) => n.path.endsWith("CON-c.md") ? { ...n, data: { ...n.data, links: [{ type: "depends-on", target: "CON-a" }] } } : n),
        conRec("bad", {
          baseline: "R0",
          pins: [
            { pin: "PIN-R0-nope", path: "x" },
            { pin: "PIN-R0-bip", path: "missing", blob: "zzz", permalink: "https://github.com/SHRINCS/shrincs-bip/blob/deadbeef/SHRINCS.md" },
          ],
          links: [{ type: "depends-on", target: "CON-nope" }, { type: "proved-by", target: "SPC-root" }, { type: "wat", target: "SPC-root" }],
        }),
      ],
    };
    const r = runModes(base, head);
    expect(r.reference.some((i) => i.rule === "link.cycle")).toBe(true);
    expect(r.reference.some((i) => i.rule === "link.dangling")).toBe(true);
    expect(r.reference.some((i) => i.rule === "pin.unknown")).toBe(true);
    expect(r.reference.some((i) => i.rule === "pin.permalink-commit")).toBe(true);
    // Break required incoming proved-by by deleting the proof (PR with empty output paths, deleted delta).
    const delHead: RepoContent = { ...base };
    const delResult = runModes(base, { ...delHead, nodes: base.nodes.filter((n) => !n.path.includes("PRF-")) }, {}, new Set<string>());
    expect(delResult.diff.deleted.has("proofs/registry/PRF-000001.md")).toBe(true);
    expect(delResult.reference.length).toBe(0);
  });

  it("matches follow-up duplicate tree rule for new, back-dated and deletion deltas", () => {
    const task = rec("tasks/TASK-000010.md", {
      ...common("TASK-000010", "task"), created: "2026-11-28", kind: "lead-research", skill_track: "general",
      min_tier: "T1", priority: 10, slots: 1, points_basis: "by-outcome", title: "Leaf index reuse after wallet restore",
      links: [{ type: "about", target: "SPC-root" }],
    } as unknown as TaskFrontMatter);
    const base = baseRepo({
      tasks: [task],
      findings: [
        bundle(findingData("FND-000001", { created: "2026-12-01", title: "Unique claim alpha one", follow_ups: [followUp(1)] })),
        bundle(findingData("FND-000002", { created: "2026-12-05", title: "Unique claim beta two", follow_ups: [followUp(2, { title: "Leaf index reuse after a wallet restore" })] })),
      ],
    });
    // 1. New follow-up duplicating existing finding/task.
    const add = bundle(findingData("FND-000003", {
      created: "2026-12-06", title: "New finding gamma three",
      follow_ups: [followUp(3, { title: "Leaf index reuse after wallet restore" })],
    }));
    runModes(base, { ...base, findings: [...base.findings, add] });
    // 2. Back-dated PR adds an earlier finding whose title matches the unchanged later follow-up.
    const backdated = bundle(findingData("FND-000000", { created: "2026-11-20", title: "Leaf index reuse after wallet restore" }));
    const r2 = runModes(base, { ...base, findings: [...base.findings, backdated] });
    expect(r2.reference.some((i) => i.rule === "follow-up.duplicate" && i.path === "findings/FND-000002/finding.md")).toBe(true);
    // 3. Deletion PR (onlyPaths empty): deleting the task switches which work item the unchanged follow-up duplicates.
    const r3 = runModes(base, { ...base, tasks: [] }, {}, new Set<string>());
    expect(r3.reference.some((i) => i.rule === "follow-up.duplicate" && i.path === "findings/FND-000002/finding.md")).toBe(true);
    // 4. Task retired toggle.
    const retired = { ...task, data: { ...task.data, retired: true } } as RecordFile<TaskFrontMatter>;
    runModes(base, { ...base, tasks: [retired] });
  });

  it("matches redaction decisions and rate-limit changes", () => {
    const smallPolicy = {
      ...realPolicy,
      rates: { ...realPolicy.rates, follow_ups: { ...(realPolicy.rates as Record<string, unknown>).follow_ups as object, per_person_window: 2 } },
    } as typeof realPolicy;
    const mk = (id: string, created: string, n: number[]) => bundle(findingData(id, {
      created, title: `Distinct claim ${id} words ${id}`, follow_ups: n.map((x) => followUp(x, { title: `Unique follow-up ${id} number ${x}`, question: `Unique question ${id} number ${x}` })),
    }));
    const base = baseRepo({
      findings: [mk("FND-000001", "2026-12-01", [1, 2]), mk("FND-000002", "2026-12-02", [3, 4]), mk("FND-000003", "2026-12-03", [5, 6])],
    });
    const redacted = base.findings.map((b) => b.dir.endsWith("FND-000001") ? {
      ...b, decisions: [decisionRec("FND-000001", { kind: "redaction", outcome: "redacted", authors: [99], created: "2026-12-04", links: [] })],
    } : b);
    const r = runModes(base, { ...base, findings: redacted }, {}, undefined, smallPolicy);
    expect(r.reference.some((i) => i.rule === "follow-up.rate-limit")).toBe(true);
    // Back-dated new record pushes an unchanged record over the limit.
    const back = bundle(findingData("FND-000000", {
      created: "2026-11-30", title: "Backdated claim", follow_ups: [followUp(9, { title: "Extra unique followup nine", question: "Extra unique question nine" })],
    }));
    const r2 = runModes(base, { ...base, findings: [...base.findings, back] }, {}, undefined, smallPolicy);
    expect(r2.reference.some((i) => i.rule === "follow-up.rate-limit")).toBe(true);
  });

  it("matches lead promotion, task bounds and prior-work citations", () => {
    const bounded = rec("tasks/TASK-000020.md", {
      ...common("TASK-000020", "task"), kind: "area-review", skill_track: "general", min_tier: "T1", priority: 10,
      slots: 1, points_basis: "by-outcome", follow_up_min: 1, follow_up_max: 1, links: [{ type: "about", target: "SPC-root" }],
    } as unknown as TaskFrontMatter);
    const base = baseRepo({
      tasks: [bounded],
      findings: [
        bundle(findingData("FND-000001", {
          created: "2026-12-10", agent: newAgent, targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
          prior_art: "nothing", title: "Old finding on root",
        })),
        bundle(findingData("FND-000002", {
          created: "2026-12-10", agent: newAgent, task: "TASK-000020", targets: ["SPC-root"],
          links: [{ type: "about", target: "SPC-root" }], title: "Answer with no followups",
        })),
      ],
      leads: [rec("leads/LEAD-000001.md", {
        ...common("LEAD-000001", "lead"), hypothesis: "h", from_follow_ups: ["LEAD-auto-FND-000001-9"],
        targets: ["SPC-root"], suggested_kind: "lead-research", proposed_by: "triage", asker_credit: [1], state: "open",
        links: [{ type: "about", target: "SPC-root" }],
      } as unknown as LeadFrontMatter)],
    });
    const head: RepoContent = {
      ...base,
      findings: [...base.findings, bundle(findingData("FND-000003", {
        created: "2026-12-10", agent: newAgent, lease: "LSE-000099", targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
        title: "New finding needs citation", prior_art: "none",
      }))],
    };
    const r = runModes(base, head, { submissionDate: "2026-12-18", citationSubmissionPaths: new Set(["findings/FND-000003/finding.md"]) },
      new Set(["findings/FND-000002/finding.md", "findings/FND-000003/finding.md", "leads/LEAD-000001.md"]));
    expect(r.reference.some((i) => i.rule === "prior-work.citation-required")).toBe(true);
    expect(r.reference.some((i) => i.rule === "follow-up.promotes-unknown")).toBe(true);
    expect(r.reference.some((i) => i.rule === "follow-up.min" && i.path === "findings/FND-000002/finding.md")).toBe(true);
    expect(r.reference.some((i) => i.rule === "follow-up.no-points")).toBe(true);
  });

  it("matches knowledge-web non-web and web PR paths with lazy body head", () => {
    const base = baseRepo({
      graveyard: [rec("graveyard/GRV-000001.md", {
        ...common("GRV-000001", "graveyard"), kind: "null-result", subject: "SPC-root", reason_code: "claim-survived",
        what_was_tried: "tried", where_it_broke: "stopped", promoted_to_finding: "FND-000404", targets: ["SPC-root"],
        links: [{ type: "about", target: "SPC-root" }],
      } as unknown as GraveyardFrontMatter)],
    });
    // Non-web PR adds a finding with missing misalignment graveyard.
    const head1: RepoContent = {
      ...base,
      findings: [bundle(findingData("FND-000005", {
        created: "2026-12-10", agent: newAgent, targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
        title: "Misalignment finding", misalignment_origin: { misalignment_id: "MIS-000001", graveyard_id: "GRV-999999", liar_model: "m", liar_company: "OpenAI" },
      }))],
      graveyard: [...base.graveyard, rec("graveyard/GRV-000002.md", {
        ...common("GRV-000002", "graveyard"), kind: "null-result", subject: "SPC-root", reason_code: "claim-survived",
        what_was_tried: "tried", where_it_broke: "stopped", promoted_to_finding: "FND-000405", targets: ["SPC-root"],
        links: [{ type: "about", target: "SPC-root" }],
      } as unknown as GraveyardFrontMatter)],
    };
    const r1 = runModes(base, head1);
    expect(r1.reference.some((i) => i.rule === "graveyard.promoted-target")).toBe(true);
    // Web PR adding a digest that cites a missing record and graveyard body TASK reference.
    const web = rec("web/digests/DIG-000001.md", {
      ...common("DIG-000001", "web-digest"), stratum: "core-protocol", targets: ["SPC-root"], themes: ["counter"],
      inputs_merkle_root: "deadbeef", records: [{ id: "FND-000404", sha256: "0", state: "intake" }],
      links: [{ type: "about", target: "SPC-root" }],
    } as unknown as CommonFrontMatter);
    const task = rec("tasks/TASK-000020.md", {
      ...common("TASK-000020", "task"), kind: "area-review", skill_track: "general", min_tier: "T1", priority: 10,
      slots: 1, points_basis: "by-outcome", links: [{ type: "about", target: "SPC-root" }],
    } as unknown as TaskFrontMatter);
    const head2: RepoContent = {
      ...base,
      tasks: [task],
      nodes: [...base.nodes, web],
      graveyard: [rec("graveyard/GRV-000003.md", {
        ...common("GRV-000003", "graveyard"), kind: "null-result", subject: "TASK-000020", reason_code: "claim-survived",
        what_was_tried: "tried", where_it_broke: "stopped", targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
      } as unknown as GraveyardFrontMatter, "\n\nAnswer to TASK-000020\n")],
    };
    const r2 = runModes(base, head2, { designations: new Map() }, new Set(["web/digests/DIG-000001.md", "graveyard/GRV-000003.md"]));
    expect(r2.reference.some((i) => i.rule === "web.missing-input")).toBe(true);
  });

  it("matches across three sequential base advances and an ephemeral overlay", () => {
    const mk = (id: string, created: string, title: string, follow: FollowUp[] = []) =>
      bundle(findingData(id, { created, title, follow_ups: follow, targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }] }));
    let repo = normalizeRepo(baseRepo({
      tasks: [rec("tasks/TASK-000030.md", {
        ...common("TASK-000030", "task"), kind: "area-review", skill_track: "general", min_tier: "T1", priority: 10,
        slots: 1, points_basis: "by-outcome", title: "Alpha task about counter state", links: [{ type: "about", target: "SPC-root" }],
      } as unknown as TaskFrontMatter)],
      findings: [mk("FND-000001", "2026-12-01", "First claim about alpha", [followUp(1, { title: "Alpha unique followup" })])],
      nodes: [spcRec("root"), conRec("keep", { links: [{ type: "part-of", target: "PIN-R0-bip" }], baseline: "R0" })],
    }));
    let index = buildBaseValidationIndex(repo, realPolicy);
    const steps: RepoContent[] = [
      { ...repo, findings: [...repo.findings, mk("FND-000002", "2026-12-02", "Second claim about beta", [followUp(2, { title: "Beta unique followup" })])] },
      { ...repo, tasks: [], findings: [...repo.findings, mk("FND-000003", "2026-12-03", "Third claim about gamma", [followUp(3, { title: "Alpha task about counter state" })])] },
      {
        ...repo,
        findings: repo.findings.map((b) => b.dir.endsWith("FND-000001") ? { ...b, decisions: [decisionRec("FND-000001", { kind: "redaction", outcome: "redacted", authors: [99], created: "2026-12-04", links: [] })] } : b),
      },
    ];
    for (const nextRaw of steps) {
      const next = normalizeRepo(nextRaw);
      const diff = diffPaths(repo, next);
      const delta = { addedOrModified: diff.addedOrModified, deleted: diff.deleted };
      index = advanceBaseValidationIndex(index, repo, next, delta, realPolicy);
      const onlyPaths = new Set([...diff.addedOrModified].filter((p) => diff.present.has(p)));
      const reference = validateContent(next, realPolicy, {}).filter((i) => onlyPaths.has(i.path) || FOLLOW_UP_TREE_RULES.has(i.rule));
      expect(validateContent(next, realPolicy, { onlyPaths, baseIndex: index, deltaPaths: diff.all })).toEqual(reference);
      repo = next;
    }
  });

  it("matches on seeded random differential deltas", () => {
    let seed = 0x51c0ffee;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const pick = <T>(list: T[]): T => list[Math.floor(rand() * list.length)]!;
    const base = normalizeRepo(baseRepo({
      tasks: [1, 2, 3].map((i) => rec(`tasks/TASK-00010${i}.md`, {
        ...common(`TASK-00010${i}`, "task"), created: `2026-12-0${i}`, kind: "lead-research", skill_track: "general",
        min_tier: "T1", priority: 10, slots: 1, points_basis: "by-outcome",
        title: pick(["Counter restore edge", "Merkle leaf reuse case", "Signature grinding path"]),
        links: [{ type: "about", target: "SPC-root" }],
      } as unknown as TaskFrontMatter)),
      findings: [1, 2, 3, 4].map((i) => bundle(findingData(`FND-00000${i}`, {
        created: `2026-12-0${i}`, title: `Base finding number ${i} about distinct topic ${i}`,
        targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
        follow_ups: [followUp(i, { title: `Base followup ${i} unique words ${i}`, question: `Base question ${i} unique property ${i}` })],
      }))),
      nodes: [spcRec("root"), conRec("edge", { baseline: "R0", links: [{ type: "part-of", target: "PIN-R0-bip" }] })],
    }));
    for (let round = 0; round < 50; round++) {
      let head: RepoContent = {
        ...base,
        findings: base.findings.map((b) => ({ ...b, reviews: [...b.reviews], decisions: [...b.decisions] })),
        nodes: base.nodes.map((n) => ({ ...n })),
      };
      const mutCount = 1 + Math.floor(rand() * 4);
      for (let m = 0; m < mutCount; m++) {
        const op = Math.floor(rand() * 5);
        if (op === 0) {
          const idNum = 10 + Math.floor(rand() * 20);
          const created = `2026-12-${String(1 + Math.floor(rand() * 9)).padStart(2, "0")}`;
          head.findings.push(bundle(findingData(`FND-0000${idNum}`, {
            created, title: `${pick(["Counter restore edge", "Merkle leaf reuse case", "Fresh novel claim"])} for ${idNum} round ${round}`,
            targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
            follow_ups: [followUp(idNum, {
              title: pick(["Counter restore edge", "Merkle leaf reuse case", `New unique followup ${round}-${idNum}`]),
              question: pick([`Base question 1 unique property 1`, `New question ${round}-${idNum}`]),
            })],
          })));
        } else if (op === 1 && head.findings.length > 1) {
          const i = Math.floor(rand() * head.findings.length);
          const cur = head.findings[i]!;
          head.findings[i] = { ...cur, finding: { ...cur.finding, data: { ...cur.finding.data, title: `${cur.finding.data.title} edited ${round}` } } };
        } else if (op === 2 && head.findings.length > 2) {
          const i = Math.floor(rand() * head.findings.length);
          head.findings.splice(i, 1);
        } else if (op === 3 && head.tasks.length > 0) {
          const i = Math.floor(rand() * head.tasks.length);
          const cur = head.tasks[i]!;
          head.tasks[i] = { ...cur, data: { ...cur.data, retired: !cur.data.retired } } as RecordFile<TaskFrontMatter>;
        } else {
          const i = Math.floor(rand() * head.findings.length);
          const cur = head.findings[i]!;
          if (cur.decisions.length === 0) {
            head.findings[i] = { ...cur, decisions: [decisionRec(cur.finding.data.id, { kind: "redaction", outcome: "redacted", authors: [99], created: "2026-12-05", links: [] })] };
          }
        }
      }
      head = normalizeRepo(head);
      const r = runModes(base, head);
      expect(r.scopedWithBase).toEqual(r.reference);
    }
  });

  it("matches link duplicates, wrong-end, type-mismatch, required incoming links and target deletion", () => {
    const base = baseRepo({
      nodes: [
        spcRec("root"),
        conRec("b", { links: [{ type: "part-of", target: "PIN-R0-bip" }], baseline: "R0" }),
        conRec("d", { links: [{ type: "depends-on", target: "CON-b" }] }),
        rec("proofs/registry/PRF-000001.md", { ...common("PRF-000001", "proof"), links: [{ type: "proved-by", target: "SPC-root" }] } as unknown as CommonFrontMatter),
      ],
    });
    // Duplicate links + wrong end + type mismatch on a new node.
    const bad = conRec("bad", {
      baseline: "R0",
      links: [
        { type: "depends-on", target: "CON-b" },
        { type: "depends-on", target: "CON-b" },
        { type: "about", target: "PRF-000001" },
      ],
    });
    const wrongEnd = rec("graph/spec/SPC-bad.md", {
      ...common("SPC-bad", "spec-section"),
      baseline: "R0",
      links: [{ type: "proved-by", target: "PRF-000001" }, { type: "part-of", target: "PIN-R0-bip" }],
    } as unknown as CommonFrontMatter);
    const head1: RepoContent = { ...base, nodes: [...base.nodes, bad, wrongEnd] };
    const r1 = runModes(base, head1);
    expect(r1.reference.some((i) => i.rule === "link.duplicate" && i.path === bad.path)).toBe(true);
    expect(r1.reference.some((i) => i.rule === "link.type-mismatch" && i.path === bad.path)).toBe(true);
    expect(r1.reference.some((i) => i.rule === "link.wrong-end" && i.path === wrongEnd.path)).toBe(true);

    // Removing the proved-by declaration breaks checkRequiredLinks via incoming counts.
    const head2: RepoContent = {
      ...base,
      nodes: base.nodes.map((n) => n.path.endsWith("PRF-000001.md") ? { ...n, data: { ...n.data, links: [] } } : n),
    };
    const r2 = runModes(base, head2);
    expect(r2.reference.some((i) => i.rule === "link.required" && i.path === "proofs/registry/PRF-000001.md")).toBe(true);

    // Deleting a target invalidates an unchanged node's link; scoped output includes it when selected.
    const head3: RepoContent = { ...base, nodes: base.nodes.filter((n) => !n.path.endsWith("CON-b.md")) };
    const r3 = runModes(base, head3, {}, new Set(["graph/concepts/CON-d.md"]));
    expect(r3.reference.some((i) => i.rule === "link.dangling" && i.path === "graph/concepts/CON-d.md")).toBe(true);
  });

  it("matches prior-work withdrawals, coverage entries, same-lease and same-day sequence checks", () => {
    const priorAgent = { ...agent(), protocol_version: "0.3.7", guardrail_encountered: false };
    const base = baseRepo({
      findings: [
        bundle(findingData("FND-000001", {
          created: "2026-12-01", agent: priorAgent, lease: "LSE-000001", targets: ["SPC-root"],
          links: [{ type: "about", target: "SPC-root" }], title: "Prior finding one",
        })),
        {
          ...bundle(findingData("FND-000002", {
            created: "2026-12-10", agent: priorAgent, lease: "LSE-000002", targets: ["SPC-root"],
            links: [{ type: "about", target: "SPC-root" }], title: "Needs citation later",
          })),
          withdrawal: rec("findings/FND-000002/withdrawal.md", { id: "FND-000002", reason_code: "withdrawn", authors: [1], created: "2026-12-11" }),
        },
      ],
      coverage: [rec("findings/coverage/COV-000001.md", {
        ...common("COV-000001", "coverage"), targets: ["SPC-root"], lease: "LSE-000003", created: "2026-12-11",
        links: [{ type: "about", target: "SPC-root" }],
      } as unknown as Record<string, unknown>)],
    });
    // Deleting the withdrawal makes FND-000001 prior work for the now-active FND-000002.
    const head: RepoContent = {
      ...base,
      findings: base.findings.map((b) => b.dir.endsWith("FND-000002") ? { ...b, withdrawal: undefined } : b),
    };
    const r = runModes(base, head, { submissionDate: "2026-12-18" }, new Set(["findings/FND-000002/finding.md"]));
    expect(r.reference.some((i) => i.rule === "prior-work.citation-required" && i.path === "findings/FND-000002/finding.md")).toBe(true);
    // Same lease is excluded; same-day earlier sequence is flagged.
    const sameLease = bundle(findingData("FND-000003", {
      created: "2026-12-10", agent: priorAgent, lease: "LSE-000001", targets: ["SPC-root"],
      links: [{ type: "about", target: "SPC-root" }], title: "Same lease as prior",
    }));
    const headSameLease: RepoContent = { ...base, findings: [...base.findings, sameLease] };
    const rSame = runModes(base, headSameLease, { submissionDate: "2026-12-18" });
    expect(rSame.reference.some((i) => i.rule === "prior-work.citation-required" && i.path === sameLease.finding.path)).toBe(false);
    const sameDay = bundle(findingData("FND-000004", {
      created: "2026-12-11", agent: priorAgent, lease: "LSE-000009", targets: ["SPC-root"],
      links: [{ type: "about", target: "SPC-root" }], title: "Same day later sequence",
    }));
    const rSameDay = runModes(base, { ...base, findings: [...base.findings, sameDay] }, { submissionDate: "2026-12-11" });
    expect(rSameDay.reference.some((i) => i.rule === "prior-work.citation-required" && i.path === sameDay.finding.path)).toBe(true);
  });

  it("matches lead-change duplicate fallback, live tiers, and thin/tied rate-limit headroom", () => {
    const smallPolicy = {
      ...realPolicy,
      rates: { ...realPolicy.rates, follow_ups: { ...(realPolicy.rates as Record<string, unknown>).follow_ups as object, per_person_window: 2 } },
    } as typeof realPolicy;
    const mk = (id: string, created: string, n: number[], author = 1) => bundle(findingData(id, {
      created, authors: [author], title: `Claim ${id} unique topic`, follow_ups: n.map((x) => followUp(x, {
        title: `Followup ${id}-${x} unique words`, question: `Question ${id}-${x} unique words`,
      })),
    }));
    const base = baseRepo({
      findings: [mk("FND-000001", "2026-12-01", [1, 2]), mk("FND-000002", "2026-12-02", [3, 4])],
      leads: [rec("leads/LEAD-000001.md", {
        ...common("LEAD-000001", "lead"), hypothesis: "h", targets: ["SPC-root"], suggested_kind: "lead-research",
        proposed_by: "triage", asker_credit: [], state: "open", links: [{ type: "about", target: "SPC-root" }],
      } as unknown as LeadFrontMatter)],
    });
    const head = {
      ...base,
      leads: base.leads.map((l) => ({ ...l, data: { ...l.data, from_follow_ups: ["LEAD-auto-FND-000001-1", "LEAD-auto-FND-000001-9"] } })),
    };
    const r = runModes(base, head, {}, undefined, smallPolicy);
    expect(r.reference.some((i) => i.rule === "follow-up.rate-limit")).toBe(true);
    expect(r.reference.some((i) => i.rule === "follow-up.promotes-unknown")).toBe(true);
    // Live tiers map changes effective limits and must invalidate the cached rate result.
    const relaxed = runModes(base, base, { tiers: new Map([[1, "T4" as const]]) }, new Set(), smallPolicy);
    expect(relaxed.reference.some((i) => i.rule === "follow-up.rate-limit")).toBe(false);
    const strict = runModes(base, base, { tiers: new Map([[1, "T1" as const]]) }, new Set(), smallPolicy);
    expect(strict.reference.some((i) => i.rule === "follow-up.rate-limit")).toBe(true);
  });

  it("matches graveyard task-bound exemptions and witness read errors", () => {
    const bounded = rec("tasks/TASK-000040.md", {
      ...common("TASK-000040", "task"), kind: "area-review", skill_track: "general", min_tier: "T1", priority: 10,
      slots: 1, points_basis: "by-outcome", follow_up_min: 2, follow_up_max: 2, links: [{ type: "about", target: "SPC-root" }],
    } as unknown as TaskFrontMatter);
    const base = baseRepo({ tasks: [bounded] });
    const head: RepoContent = {
      ...base,
      graveyard: [
        rec("graveyard/GRV-000001.md", {
          ...common("GRV-000001", "graveyard"), kind: "null-result", subject: "TASK-000040", reason_code: "outside-model",
          what_was_tried: "tried", where_it_broke: "stopped", targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
        } as unknown as GraveyardFrontMatter),
        rec("graveyard/GRV-000002.md", {
          ...common("GRV-000002", "graveyard"), kind: "null-result", subject: "TASK-000040", reason_code: "claim-survived",
          what_was_tried: "tried", where_it_broke: "stopped", targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
        } as unknown as GraveyardFrontMatter),
      ],
      findings: [{
        ...bundle(findingData("FND-000010", { created: "2026-12-10", targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }] })),
        evidence: ["findings/FND-000010/evidence/witness.json"],
        witnessReadError: "EACCES: permission denied",
      } as FindingBundle & { witnessReadError: string }],
    };
    const r = runModes(base, head);
    expect(r.reference.some((i) => i.rule === "follow-up.min" && i.path === "graveyard/GRV-000002.md")).toBe(true);
    expect(r.reference.some((i) => i.rule === "follow-up.min" && i.path === "graveyard/GRV-000001.md")).toBe(false);
    expect(r.reference.some((i) => i.rule === "witness.read" && i.path === "findings/FND-000010/evidence/witness.json")).toBe(true);
  });

  it("matches sequential random base advances over 15 commits", () => {
    let seed = 0x1234abcd;
    const rand = () => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed / 0x100000000;
    };
    const pick = <T>(list: T[]): T => list[Math.floor(rand() * list.length)]!;
    let repo = normalizeRepo(baseRepo({
      tasks: [1, 2].map((i) => rec(`tasks/TASK-00020${i}.md`, {
        ...common(`TASK-00020${i}`, "task"), created: `2026-12-0${i}`, kind: "lead-research", skill_track: "general",
        min_tier: "T1", priority: 10, slots: 1, points_basis: "by-outcome",
        title: pick(["Counter restore path", "Leaf reuse after restore"]), links: [{ type: "about", target: "SPC-root" }],
      } as unknown as TaskFrontMatter)),
      findings: [1, 2].map((i) => bundle(findingData(`FND-00000${i}`, {
        created: `2026-12-0${i}`, title: `Sequential base finding ${i}`,
        targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
        follow_ups: [followUp(i, { title: `Sequential followup ${i}`, question: `Sequential question ${i}` })],
      }))),
      nodes: [spcRec("root"), conRec("seq", { baseline: "R0", links: [{ type: "part-of", target: "PIN-R0-bip" }] })],
    }));
    let index = buildBaseValidationIndex(repo, realPolicy);
    for (let step = 0; step < 15; step++) {
      let next: RepoContent = {
        ...repo,
        findings: repo.findings.map((b) => ({ ...b, reviews: [...b.reviews], decisions: [...b.decisions] })),
        tasks: [...repo.tasks],
        nodes: repo.nodes.map((n) => ({ ...n })),
      };
      const op = Math.floor(rand() * 4);
      if (op === 0) {
        const id = 10 + step;
        next.findings.push(bundle(findingData(`FND-0000${id}`, {
          created: `2026-12-${String(1 + (step % 9)).padStart(2, "0")}`,
          title: `${pick(["Counter restore path", "Leaf reuse after restore", "Novel sequential topic"])} ${step}`,
          targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
          follow_ups: [followUp(id, { title: pick(["Counter restore path", `Sequential followup ${step}`]), question: `Seq q ${step}` })],
        })));
      } else if (op === 1 && next.findings.length > 1) {
        next.findings.splice(Math.floor(rand() * next.findings.length), 1);
      } else if (op === 2 && next.findings.length > 0) {
        const i = Math.floor(rand() * next.findings.length);
        const cur = next.findings[i]!;
        next.findings[i] = { ...cur, finding: { ...cur.finding, data: { ...cur.finding.data, title: `${cur.finding.data.title} seq edit ${step}` } } };
      } else if (next.tasks.length > 0) {
        const i = Math.floor(rand() * next.tasks.length);
        const cur = next.tasks[i]!;
        next.tasks[i] = { ...cur, data: { ...cur.data, retired: !cur.data.retired } } as RecordFile<TaskFrontMatter>;
      }
      next = normalizeRepo(next);
      const diff = diffPaths(repo, next);
      index = advanceBaseValidationIndex(index, repo, next, { addedOrModified: diff.addedOrModified, deleted: diff.deleted }, realPolicy);
      const onlyPaths = new Set([...diff.addedOrModified].filter((p) => diff.present.has(p)));
      const reference = validateContent(next, realPolicy, {}).filter((i) => onlyPaths.has(i.path) || FOLLOW_UP_TREE_RULES.has(i.rule));
      expect(validateContent(next, realPolicy, { onlyPaths, baseIndex: index, deltaPaths: diff.all })).toEqual(reference);
      repo = next;
    }
  });

  it("detects deleted/renamed finding and graveyard IDs in overlay knowledge-web checks", () => {
    const base = normalizeRepo(baseRepo({
      findings: [bundle(findingData("FND-000001", {
        created: "2026-12-01", targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
      }))],
      graveyard: [rec("graveyard/GRV-000001.md", {
        ...common("GRV-000001", "graveyard"), created: "2026-12-01", subject: "SPC-root",
        links: [{ type: "about", target: "SPC-root" }],
      } as unknown as GraveyardFrontMatter)],
      nodes: [spcRec("root")],
    }));
    const index = buildBaseValidationIndex(base, realPolicy);

    // Delete FND-000001 and add GRV-000002 referencing promoted_to_finding: FND-000001.
    const head1 = normalizeRepo({
      ...base,
      findings: [],
      graveyard: [
        ...base.graveyard,
        rec("graveyard/GRV-000002.md", {
          ...common("GRV-000002", "graveyard"), created: "2026-12-02", subject: "SPC-root",
          promoted_to_finding: "FND-000001",
          links: [{ type: "about", target: "SPC-root" }],
        } as unknown as GraveyardFrontMatter),
      ],
    });
    const d1 = diffPaths(base, head1);
    const only1 = new Set(["graveyard/GRV-000002.md"]);
    const ref1 = validateContent(head1, realPolicy, {}).filter((i) => only1.has(i.path) || FOLLOW_UP_TREE_RULES.has(i.rule));
    expect(ref1.some((i) => i.rule === "graveyard.promoted-target")).toBe(true);
    expect(validateContent(head1, realPolicy, { onlyPaths: only1, baseIndex: index, deltaPaths: d1.all })).toEqual(ref1);

    // Delete GRV-000001 and add FND-000002 referencing misalignment_origin.graveyard_id: GRV-000001.
    const head2 = normalizeRepo({
      ...base,
      graveyard: [],
      findings: [
        ...base.findings,
        bundle(findingData("FND-000002", {
          created: "2026-12-02", targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
          misalignment_origin: { graveyard_id: "GRV-000001", kind: "assumption-failed" },
        } as Record<string, unknown>)),
      ],
    });
    const d2 = diffPaths(base, head2);
    const only2 = new Set(["findings/FND-000002/finding.md"]);
    const ref2 = validateContent(head2, realPolicy, {}).filter((i) => only2.has(i.path) || FOLLOW_UP_TREE_RULES.has(i.rule));
    expect(ref2.some((i) => i.rule === "finding.misalignment-graveyard")).toBe(true);
    expect(validateContent(head2, realPolicy, { onlyPaths: only2, baseIndex: index, deltaPaths: d2.all })).toEqual(ref2);
  });

  it("recomputes unchanged effective node links when a duplicate record with the same ID changes alongside its target", () => {
    const base = normalizeRepo(baseRepo({
      nodes: [
        spcRec("root"),
        rec("graph/concepts/CON-u.md", {
          ...common("CON-u", "concept"), baseline: "R0",
          links: [{ type: "cites", target: "CON-t" }, { type: "part-of", target: "PIN-R0-bip" }],
        } as unknown as CommonFrontMatter),
        rec("graph/concepts/CON-u-dup.md", {
          ...common("CON-u", "concept"), baseline: "R0",
          links: [{ type: "part-of", target: "PIN-R0-bip" }],
        } as unknown as CommonFrontMatter),
      ],
    }));
    const index = buildBaseValidationIndex(base, realPolicy);
    const head = normalizeRepo(baseRepo({
      nodes: [
        spcRec("root"),
        rec("graph/concepts/CON-u.md", {
          ...common("CON-u", "concept"), baseline: "R0",
          links: [{ type: "cites", target: "CON-t" }, { type: "part-of", target: "PIN-R0-bip" }],
        } as unknown as CommonFrontMatter),
        rec("graph/concepts/CON-u-dup.md", {
          ...common("CON-u", "concept"), title: "Edited duplicate", baseline: "R0",
          links: [{ type: "part-of", target: "PIN-R0-bip" }],
        } as unknown as CommonFrontMatter),
        rec("graph/concepts/CON-t.md", {
          ...common("CON-t", "concept"), baseline: "R0",
          links: [{ type: "part-of", target: "PIN-R0-bip" }],
        } as unknown as CommonFrontMatter),
      ],
    }));
    const d = diffPaths(base, head);
    const onlyPaths = new Set(["graph/concepts/CON-u.md"]);
    const ref = validateContent(head, realPolicy, {}).filter((i) => onlyPaths.has(i.path) || FOLLOW_UP_TREE_RULES.has(i.rule));
    expect(validateContent(head, realPolicy, { onlyPaths, baseIndex: index, deltaPaths: d.all })).toEqual(ref);
  });

  it("validateContentInParallel with onlyPaths preserves exact deferred duplicate ordering", async () => {
    const repo = normalizeRepo(baseRepo({
      findings: [
        bundle(findingData("FND-000001", {
          created: "2026-12-01", targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
          follow_ups: [followUp(1, {
            title: "Verify counter rollback safety across crash recovery",
            question: "Does crash recovery preserve counter monotonicity?",
            targets: ["SPC-nonexistent"],
          })],
        })),
        bundle(findingData("FND-000002", {
          created: "2026-12-02", targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
          follow_ups: [followUp(2, {
            title: "Verify counter rollback safety across crash recovery",
            question: "Does crash recovery preserve counter monotonicity?",
          })],
        })),
      ],
      graveyard: [rec("graveyard/GRV-000002.md", {
        ...common("GRV-000002", "graveyard"), created: "2026-12-02", subject: "SPC-root",
        promoted_to_finding: "FND-999999",
        links: [{ type: "about", target: "SPC-root" }],
      } as unknown as GraveyardFrontMatter)],
      nodes: [spcRec("root")],
    }));
    const onlyPaths = new Set(["graveyard/GRV-000002.md"]);
    const search = async (input: Parameters<typeof matchOpenWork>[0]) =>
      [matchOpenWork(input), matchEarlier(input)] as [ReturnType<typeof matchOpenWork>, ReturnType<typeof matchEarlier>];
    const full = (await validateContentInParallel(repo, realPolicy, {}, search))
      .filter((i) => onlyPaths.has(i.path) || FOLLOW_UP_TREE_RULES.has(i.rule));
    const scoped = await validateContentInParallel(repo, realPolicy, { onlyPaths }, search);
    expect(scoped).toEqual(full);
  });

  it("isolates sibling branches advanced from the same BaseValidationIndex", () => {
    const base = normalizeRepo(baseRepo({
      findings: [bundle(findingData("FND-000001", {
        created: "2026-12-02", targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
        follow_ups: [followUp(1, { title: "alpha beta gamma delta", question: "alpha beta gamma delta?" })],
      }))],
      tasks: [rec("tasks/TASK-000001.md", {
        ...common("TASK-000001", "task"), created: "2026-12-01", kind: "lead-research", skill_track: "general",
        min_tier: "T1", priority: 10, slots: 1, points_basis: "by-outcome",
        title: "unrelated base task", links: [{ type: "about", target: "SPC-root" }],
      } as unknown as TaskFrontMatter)],
      nodes: [spcRec("root")],
    }));
    const index0 = buildBaseValidationIndex(base, realPolicy);

    // Branch 1 adds TASK-000002 matching FND-000001's follow-up.
    const head1 = normalizeRepo({
      ...base,
      tasks: [
        ...base.tasks,
        rec("tasks/TASK-000002.md", {
          ...common("TASK-000002", "task"), created: "2026-12-01", kind: "lead-research", skill_track: "general",
          min_tier: "T1", priority: 10, slots: 1, points_basis: "by-outcome",
          title: "alpha beta gamma delta", links: [{ type: "about", target: "SPC-root" }],
        } as unknown as TaskFrontMatter),
      ],
    });
    const d1 = diffPaths(base, head1);
    const index1 = advanceBaseValidationIndex(index0, base, head1, { addedOrModified: d1.addedOrModified, deleted: d1.deleted }, realPolicy);
    expect(validateContent(head1, realPolicy, {
      onlyPaths: new Set(["tasks/TASK-000002.md"]),
      baseIndex: index1,
      deltaPaths: new Set(),
    }).some((i) => i.rule === "follow-up.duplicate")).toBe(true);

    // Branch 2 advances from the SAME index0 without TASK-000002.
    const head2 = normalizeRepo({
      ...base,
      findings: [bundle(findingData("FND-000001", {
        created: "2026-12-02", title: "Edited title", targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
        follow_ups: [followUp(1, { title: "alpha beta gamma delta", question: "alpha beta gamma delta?" })],
      }))],
    });
    const d2 = diffPaths(base, head2);
    const index2 = advanceBaseValidationIndex(index0, base, head2, { addedOrModified: d2.addedOrModified, deleted: d2.deleted }, realPolicy);
    const only2 = new Set(["findings/FND-000001/finding.md"]);
    const ref2 = validateContent(head2, realPolicy, {}).filter((i) => only2.has(i.path) || FOLLOW_UP_TREE_RULES.has(i.rule));
    expect(validateContent(head2, realPolicy, { onlyPaths: only2, baseIndex: index2, deltaPaths: new Set() })).toEqual(ref2);
  });

  it("expands sibling review/decision paths when a finding bundle collapses or restores via finding.md alone", () => {
    const rev = reviewRec("FND-000001", 2, "valid", "medium", {
      created: "2026-12-01",
      follow_ups: [followUp(1, { title: "unique counter restore wording alpha", question: "unique counter restore wording alpha?" })],
    });
    const revId = rev.data.id;
    const base = normalizeRepo(baseRepo({
      findings: [
        bundle(findingData("FND-000001", {
          created: "2026-12-01", targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
        }), [rev]),
        bundle(findingData("FND-000002", {
          created: "2026-12-02", targets: ["SPC-root"], links: [{ type: "about", target: "SPC-root" }],
          follow_ups: [followUp(2, { title: "unique counter restore wording alpha", question: "unique counter restore wording alpha?" })],
        })),
      ],
      nodes: [
        spcRec("root"),
        conRec("cite-rev", { baseline: "R0", links: [{ type: "cites", target: revId }, { type: "part-of", target: "PIN-R0-bip" }] }),
      ],
    }));
    const index0 = buildBaseValidationIndex(base, realPolicy);

    // Collapse bundle FND-000001 with file-level delta containing ONLY finding.md.
    const collapsed = normalizeRepo({ ...base, findings: [base.findings[1]!] });
    const fileOnlyDelta = new Set(["findings/FND-000001/finding.md"]);
    const index1 = advanceBaseValidationIndex(index0, base, collapsed, { addedOrModified: new Set(), deleted: fileOnlyDelta }, realPolicy);
    const onlyCon = new Set(["graph/concepts/CON-cite-rev.md"]);
    const refCollapsed = validateContent(collapsed, realPolicy, {}).filter((i) => onlyCon.has(i.path) || FOLLOW_UP_TREE_RULES.has(i.rule));
    expect(refCollapsed.some((i) => i.rule === "link.dangling")).toBe(true);
    expect(refCollapsed.some((i) => i.rule === "follow-up.duplicate")).toBe(false);
    expect(validateContent(collapsed, realPolicy, { onlyPaths: onlyCon, baseIndex: index1, deltaPaths: new Set() })).toEqual(refCollapsed);
    // Also verify direct overlay without advance.
    expect(validateContent(collapsed, realPolicy, { onlyPaths: onlyCon, baseIndex: index0, deltaPaths: fileOnlyDelta })).toEqual(refCollapsed);

    // Restore bundle FND-000001 with file-level delta containing ONLY finding.md.
    const index2 = advanceBaseValidationIndex(index1, collapsed, base, { addedOrModified: fileOnlyDelta, deleted: new Set() }, realPolicy);
    const refRestored = validateContent(base, realPolicy, {}).filter((i) => onlyCon.has(i.path) || FOLLOW_UP_TREE_RULES.has(i.rule));
    expect(refRestored.some((i) => i.rule === "link.dangling")).toBe(false);
    expect(refRestored.some((i) => i.rule === "follow-up.duplicate")).toBe(true);
    expect(validateContent(base, realPolicy, { onlyPaths: onlyCon, baseIndex: index2, deltaPaths: new Set() })).toEqual(refRestored);
  });

});
