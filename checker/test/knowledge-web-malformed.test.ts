import { describe, expect, it } from "vitest";
import {
  ALL_SUBLAYER_IDS,
  buildFindingWeb,
  buildKnowledgeAtlas,
  buildLeaseKnowledgeContext,
  classifyCuratedNode,
  classifyPinKey,
  classifyRecordMission,
  classifySublayer,
  classifyTargetIdStratum,
  compareSourcePin,
  rankGraveyardForReverification,
  resolveLocusStratum,
  syntheticTaskLineageTree,
  validateContent,
  validateKnowledgeWeb,
  type CommonFrontMatter,
  type FindingBundle,
  type FindingFrontMatter,
  type GraveyardFrontMatter,
  type PinRef,
  type RepoContent,
  type WebDigestFrontMatter,
  type WebTopicFrontMatter,
} from "../src/index.ts";
import { BLOB, common, emptyRepo, findingData, pinRec, policy, rec, spcRec } from "./fixtures.ts";

/** Wrong YAML types that schema validation rejects but malformed front matter can still carry into the atlas. */
const MALFORMED: unknown[] = [null, false, 0, 42, "", "not-a-list", {}, { target: 42 }, [], [null, 42, {}, "ok"]];

function malformedLinks(): unknown[] {
  return [
    null,
    false,
    42,
    "not-an-array",
    {},
    { target: "SPC-fxmss" },
    [null, false, 42, "x", "TASK-000001", [], {}],
    // Link objects missing `target` or carrying a non-string target (production hygiene crash).
    [{ type: "about" }, { type: "about", target: 42 }, { type: "about", target: null }],
    // Mixed array: malformed entries are ignored while the valid link still resolves.
    [null, 42, "x", {}, { target: 42, type: "about" }, { type: "about", target: "SPC-fxmss" }],
  ];
}

function malformedPins(): unknown[] {
  return [
    null,
    false,
    42,
    "not-an-array",
    {},
    { pin: "PIN-R1-bip", path: "SHRINCS.md" },
    [null, 42, "x", {}, { pin: 42, path: {}, symbol: [] }],
    [{ pin: "PIN-R1-bip", path: "SHRINCS.md", blob: 42, lines: {}, symbol: false }, { pin: 7 }],
  ];
}

function malformedRepo(): RepoContent {
  const finding: FindingBundle = {
    dir: "findings/FND-000001",
    finding: rec("findings/FND-000001/finding.md", findingData("FND-000001", {
      baseline: "R1",
      // Non-array link/target/pin fields, missing link targets, scalar titles/summaries and malformed ids.
      task: 42 as unknown as string,
      links: [null, 42, "x", {}, { type: "about" }, { type: "about", target: 42 }] as unknown as FindingFrontMatter["links"],
      targets: "SPC-fxmss" as unknown as string[],
      pins: { pin: 42 } as unknown as PinRef[],
      title: 123 as unknown as string,
      summary: { bad: true } as unknown as string,
      authors: "1" as unknown as number[],
      claimed_severity: { level: "high" } as unknown as FindingFrontMatter["claimed_severity"],
      assumptions: "none" as unknown as string[],
      finding_type: 7 as unknown as FindingFrontMatter["finding_type"],
      misalignment_origin: {
        graveyard_id: 42,
        liar_model: [1, "a"],
        liar_company: { x: 1 },
        original_authors: "x",
        false_claim: 5,
        bedrock_verifiers: [1, "b"],
      } as unknown as FindingFrontMatter["misalignment_origin"],
      created: true as unknown as string,
    })),
    reviews: [
      rec("findings/FND-000001/reviews/REV-000001.md", {
        ...common("REV-000001", "review"),
        type: "review",
        subject: 42,
        verdict: { x: 1 },
        severity_assessment: "high",
        reproduction: 99,
        duplicate_of: {},
        authors: "x",
        title: [],
        summary: false,
        created: {},
        links: "not-an-array",
        pins: 42,
      }) as never,
    ],
    decisions: [
      rec("findings/FND-000001/decisions/DEC-000001.md", {
        id: "DEC-000001",
        type: "decision",
        subject: false,
        kind: {},
        outcome: 42,
        verified_severity: [],
        reason: {},
        summary: 99,
        title: true,
        authors: null,
        created: [],
      }) as never,
    ],
    evidence: [],
  };

  const findingWithoutTargets: FindingBundle = {
    dir: "findings/FND-000003",
    finding: rec("findings/FND-000003/finding.md", findingData("FND-000003", {
      baseline: "R1",
      task: false as unknown as string,
      links: [{ type: "about" }] as unknown as FindingFrontMatter["links"],
      targets: 42 as unknown as string[],
      pins: "pins" as unknown as PinRef[],
      title: [1, 2] as unknown as string,
      summary: null as unknown as string,
      authors: {} as unknown as number[],
      claimed_severity: false as unknown as FindingFrontMatter["claimed_severity"],
      assumptions: { a: 1 } as unknown as string[],
      misalignment_origin: "oops" as unknown as FindingFrontMatter["misalignment_origin"],
      created: [] as unknown as string,
    })),
    reviews: [],
    decisions: [],
    evidence: [],
  };

  const task = rec("tasks/TASK-000001.md", {
    ...common("TASK-000001", "task"),
    type: "task",
    kind: "audit",
    scope: "s",
    targets: 42,
    pins: "pins",
    links: "links",
    parent: 99,
    authors: "x",
    title: [1, 2],
    summary: { a: 1 },
    retired: "yes",
    created: false,
  }) as never;

  const graveyard = rec("graveyard/GRV-000001.md", {
    ...common("GRV-000001", "graveyard"),
    type: "graveyard",
    kind: "null-result",
    subject: [1, 2],
    reason_code: 42,
    targets: { a: 1 },
    pins: 42,
    links: { target: "SPC-fxmss" },
    promoted_to_finding: 42,
    what_was_tried: 42,
    where_it_broke: {},
    agent: "string-agent",
    title: [],
    summary: false,
    authors: {},
    baseline: [],
    created: false,
  } as unknown as GraveyardFrontMatter);

  const lead = rec("leads/LEAD-000001.md", {
    ...common("LEAD-000001", "lead"),
    type: "lead",
    hypothesis: "h",
    targets: "SPC-fxmss",
    pins: 42,
    links: {},
    source_questions: "CHG-000001",
    resulting_tasks: [1, "TASK-000001"],
    state: {},
    title: [],
    summary: 7,
    authors: "x",
    created: false,
  }) as never;

  const coverage = rec("coverage/COV-000001.md", {
    ...common("COV-000001", "coverage"),
    type: "coverage",
    targets: 42,
    task: {},
    title: [],
    summary: false,
    authors: {},
    created: 99,
  }) as never;

  const standaloneReview = rec("reviews/REV-000002.md", {
    ...common("REV-000002", "review"),
    type: "review",
    subject: ["GRV-000001"],
    verdict: 42,
    severity_assessment: { level: { bad: true } },
    reproduction: {},
    authors: 7,
    title: { x: 1 },
    summary: [1],
    created: false,
  }) as never;

  const standaloneDecision = rec("decisions/DEC-000002.md", {
    id: "DEC-000002",
    type: "decision",
    subject: { id: "GRV-000001" },
    kind: 42,
    outcome: ["accepted"],
    verified_severity: { level: "high" },
    reason: 7,
    summary: {},
    title: [],
    authors: "x",
    created: {},
  }) as never;

  const malformedNode = rec("graph/code/COD-net-node-bad.md", {
    ...common("COD-net-node-bad", "code-location"),
    type: "code-location",
    baseline: "R1",
    pins: [null, 42, "x", {}, { pin: 42, path: {}, symbol: [] }],
    links: [{ type: "part-of" }, 42, "x"],
    targets: 42,
    authors: "1",
    title: [1, 2],
    summary: { bad: true },
    created: false,
  }) as never;

  const topic = rec<WebTopicFrontMatter>("web/topics/TOP-core-protocol-bad.md", {
    ...(common("TOP-core-protocol-bad", "web-topic") as unknown as CommonFrontMatter),
    type: "web-topic",
    stratum: 42,
    targets: "SPC-fxmss",
    themes: 7,
    records: "not-an-array",
    digests: { a: 1 },
    inputs_merkle_root: 42,
    cross_stratum_refs: 42,
    authors: "x",
    title: [],
    summary: {},
    created: false,
    links: 42,
    pins: "pins",
  } as unknown as WebTopicFrontMatter);

  const digest = rec<WebDigestFrontMatter>("web/digests/DIG-core-protocol-9999.md", {
    ...(common("DIG-core-protocol-9999", "web-digest") as unknown as CommonFrontMatter),
    type: "web-digest",
    stratum: { name: "core-protocol" },
    targets: 42,
    themes: "fxmss",
    records: [null, 7, "str", {}, { id: 42 }, { id: "GRV-000001", sha256: {}, state: 42, severity: {} }],
    inputs_merkle_root: [],
    cross_stratum_refs: { a: 1 },
    authors: "x",
    title: 7,
    summary: [],
    created: {},
  } as unknown as WebDigestFrontMatter);

  return emptyRepo({
    baselineCurrent: "R1",
    pins: [
      pinRec("bip", { id: "PIN-R1-bip", baseline: "R1", unverified: "not-an-array" as unknown as string[] }),
      pinRec("net-node", { id: "PIN-R1-net-node", key: "net-node", baseline: "R1", repo: "shrincsnet/bitcoin-dev" }),
      pinRec("mixed", {
        id: "PIN-R1-mixed",
        key: "mixed",
        baseline: "R1",
        unverified: [42, { x: 1 }, "paths"] as unknown as string[],
      }),
    ],
    tasks: [task],
    findings: [finding, findingWithoutTargets],
    reviews: [standaloneReview],
    decisions: [standaloneDecision],
    leads: [lead],
    graveyard: [graveyard],
    nodes: [
      spcRec("fxmss", { id: "SPC-fxmss", baseline: "R1", pins: [{ pin: "PIN-R1-bip", path: "SHRINCS.md", blob: BLOB, lines: "1-30" }], links: [{ type: "part-of", target: "PIN-R1-bip" }] }),
      malformedNode,
      topic,
      digest,
    ],
    coverage: [coverage],
  });
}

describe("Malformed YAML front matter degrades in knowledge-web helpers", () => {
  it("guards resolveLocusStratum against scalar/object lists, missing targets and non-string fields", () => {
    const nodeMap = new Map([
      ["SPC-fxmss", { stratum: "core-protocol" as const, isConcrete: false }],
      ["COD-net-node-x", { stratum: "core-node" as const, isConcrete: true }],
    ]);
    const inherited = new Map([["TASK-000001", "core-node" as const]]);
    for (const bad of MALFORMED) {
      expect(() => resolveLocusStratum({ targets: bad, pins: bad, links: bad, findingType: bad, subject: bad, explicitStratum: bad }, nodeMap, inherited)).not.toThrow();
      for (const links of malformedLinks()) {
        expect(() => resolveLocusStratum({ targets: ["SPC-fxmss"], links }, nodeMap, inherited)).not.toThrow();
      }
      for (const pins of malformedPins()) {
        expect(() => resolveLocusStratum({ pins }, nodeMap, inherited)).not.toThrow();
      }
    }
    const mixed = resolveLocusStratum(
      { targets: ["SPC-fxmss"], links: [null, 42, "x", {}, { target: 42 }, { type: "about", target: "COD-net-node-x" }] },
      nodeMap,
      inherited,
    );
    expect(mixed.primary).toBe("core-node");
    for (const bad of MALFORMED) {
      expect(resolveLocusStratum({ links: bad }, nodeMap, inherited).primary).toBe("core-protocol");
    }
  });

  it("guards classifySublayer, classifyPinKey, classifyTargetIdStratum and classifyCuratedNode", () => {
    for (const bad of MALFORMED) {
      for (const stratum of ["core-protocol", "core-consensus", "core-node", "auxiliary-apps"] as const) {
        expect(() => classifySublayer(stratum, { id: bad, targets: bad, pins: bad })).not.toThrow();
      }
      expect(() => classifyPinKey(bad, bad, policy.strata, bad)).not.toThrow();
      expect(() => classifyTargetIdStratum(bad)).not.toThrow();
      const node = rec("graph/code/COD-net-node-bad.md", {
        ...common("COD-net-node-bad", "code-location"),
        type: "code-location",
        pins: bad,
        links: bad,
        targets: bad,
        stratum: bad,
        authors: bad,
      }) as never;
      expect(() => classifyCuratedNode(node, policy.strata!)).not.toThrow();
    }
    expect(classifyPinKey(42, {}, policy.strata!, false)).toBe("core-protocol");
    expect(classifyTargetIdStratum({})).toBe("core-protocol");
    expect(ALL_SUBLAYER_IDS).toContain(classifySublayer("core-node", { id: 42, targets: "src/qt/x", pins: 7 }));
  });

  it("guards classifyRecordMission against malformed front-matter fields", () => {
    const repo = malformedRepo();
    const atlas = buildKnowledgeAtlas(repo, { outcomes: [], nodeStatuses: {}, followUps: [] });
    const index = {
      nodeMeta: new Map([
        ["SPC-fxmss", { stratum: "core-protocol" as const, isConcrete: false, pinKeys: [] }],
        ["COD-net-node-x", { stratum: "core-node" as const, isConcrete: true, pinKeys: [] }],
      ]),
      inheritedStratum: new Map(),
      taskTargets: new Map(),
      taskIdSet: new Set(["TASK-000001"]),
    };
    for (const bad of MALFORMED) {
      for (const links of malformedLinks()) {
        expect(() => classifyRecordMission({
          id: bad,
          targets: bad,
          pins: bad,
          links,
          findingType: bad,
          subject: bad,
          title: bad,
          summary: bad,
          claim: bad,
          explicitStratum: bad,
        })).not.toThrow();
        expect(() => classifyRecordMission({
          id: bad,
          targets: bad,
          pins: bad,
          links,
          findingType: bad,
          subject: bad,
          title: bad,
          summary: bad,
          claim: bad,
          explicitStratum: bad,
        }, index)).not.toThrow();
      }
      for (const pins of malformedPins()) {
        expect(() => classifyRecordMission({ pins, targets: bad, links: bad })).not.toThrow();
      }
    }
    const mission = classifyRecordMission({
      id: "FND-000001",
      targets: [42, null, "COD-net-node-x"] as unknown as string[],
      links: [null, {}, { target: 7 }, { type: "about", target: "COD-net-node-x" }] as never,
      pins: [null, { pin: 42 }] as never,
    }, index);
    expect(mission.stratum).toBe("core-node");
    expect(mission.anchorTarget).toBe("COD-net-node-x");
    expect(atlas.records.size).toBeGreaterThan(0);
  });

  it("builds the atlas from malformed front matter without TypeError", () => {
    const repo = malformedRepo();
    expect(() => buildKnowledgeAtlas(repo, { outcomes: [], nodeStatuses: {}, followUps: [] })).not.toThrow();
    const atlas = buildKnowledgeAtlas(repo, { outcomes: [], nodeStatuses: {}, followUps: [] });
    expect(atlas.records.has("FND-000001")).toBe(true);
    expect(atlas.records.has("GRV-000001")).toBe(true);
    expect(atlas.records.has("TASK-000001")).toBe(true);
    expect(atlas.records.has("LEAD-000001")).toBe(true);
    expect(atlas.records.has("COV-000001")).toBe(true);
    expect(atlas.records.has("TOP-core-protocol-bad")).toBe(true);
    expect(atlas.records.has("DIG-core-protocol-9999")).toBe(true);
  });

  it("validateKnowledgeWeb reports validation issues instead of throwing on malformed front matter", () => {
    const repo = malformedRepo();
    let issues: ReturnType<typeof validateKnowledgeWeb> = [];
    expect(() => {
      issues = validateKnowledgeWeb(repo, policy);
    }).not.toThrow();
    expect(issues.some((i) => i.rule.startsWith("web."))).toBe(true);
  });

  it("keeps finding-web, lease context, lineage, ranking and pin comparison safe on the malformed atlas", () => {
    const repo = malformedRepo();
    const atlas = buildKnowledgeAtlas(repo, { outcomes: [], nodeStatuses: {}, followUps: [] });
    expect(() => buildFindingWeb(atlas, { stratum: "core-protocol", include_in_review: true }, "test-boundary")).not.toThrow();
    expect(() => buildFindingWeb(atlas, { target: "SPC-fxmss", include_in_review: true }, "test-boundary")).not.toThrow();
    expect(() => rankGraveyardForReverification(repo, atlas)).not.toThrow();
    expect(() => syntheticTaskLineageTree(atlas, {
      id: "TASK-999999",
      kind: "task",
      title: 42 as unknown as string,
      state: "open",
      subject: 42 as unknown as string | null,
      targets: "SPC-fxmss" as unknown as string[],
    }, 2)).not.toThrow();
    expect(() => syntheticTaskLineageTree(atlas, {
      id: "TASK-999998",
      kind: "task",
      title: "t",
      state: "open",
      subject: "SPC-fxmss",
      targets: [42, null, "SPC-fxmss"] as unknown as string[],
    }, 2)).not.toThrow();
    expect(() => buildLeaseKnowledgeContext(atlas, {
      taskId: "TASK-000001",
      targets: 42 as unknown as string[],
      pins: "pins" as unknown as string[],
      subject: {} as unknown as string,
      siteOrigin: "https://example.test",
    }, "test-boundary")).not.toThrow();
    expect(() => buildLeaseKnowledgeContext(atlas, {
      taskId: "TASK-000001",
      targets: [42, "SPC-fxmss"] as unknown as string[],
      pins: [null, "PIN-R1-bip"] as unknown as string[],
      subject: 42 as unknown as string,
      siteOrigin: "https://example.test",
      independent: true,
    }, "test-boundary")).not.toThrow();
    for (const bad of MALFORMED) {
      expect(() => compareSourcePin(atlas, { pin: bad, path: bad } as unknown as PinRef)).not.toThrow();
      expect(() => compareSourcePin(atlas, { pin: "PIN-R1-mixed", path: bad, unverified: bad } as unknown as PinRef)).not.toThrow();
    }
    expect(() => compareSourcePin(atlas, { pin: "PIN-R1-bip", path: "SHRINCS.md" as unknown as string, blob: 42 } as unknown as PinRef)).not.toThrow();
  });

  it("validateContent reaches ordinary schema/link/web issues instead of a Knowledge Web TypeError", () => {
    const repo = emptyRepo({
      baselineCurrent: "R1",
      pins: [pinRec("bip", { id: "PIN-R1-bip", baseline: "R1" })],
      findings: [{
        dir: "findings/FND-000001",
        finding: rec("findings/FND-000001/finding.md", findingData("FND-000001", {
          baseline: "R1",
          task: 42 as unknown as string,
          links: [null, 42, "x", {}, { type: "about" }] as unknown as FindingFrontMatter["links"],
          targets: "SPC-fxmss" as unknown as string[],
          pins: { pin: 42 } as unknown as PinRef[],
          title: 123 as unknown as string,
          summary: { bad: true } as unknown as string,
          authors: "1" as unknown as number[],
        })),
        reviews: [],
        decisions: [],
        evidence: [],
      }],
      nodes: [
        spcRec("fxmss", { id: "SPC-fxmss", baseline: "R1", pins: [{ pin: "PIN-R1-bip", path: "SHRINCS.md", blob: BLOB, lines: "1-30" }], links: [{ type: "part-of", target: "PIN-R1-bip" }] }),
        rec("web/topics/TOP-core-protocol-bad.md", {
          ...common("TOP-core-protocol-bad", "web-topic"),
          type: "web-topic",
          stratum: 42,
          targets: "SPC-fxmss",
          themes: 7,
          records: "not-an-array",
          digests: { a: 1 },
          inputs_merkle_root: 42,
          cross_stratum_refs: 42,
          authors: "x",
          title: [],
          summary: {},
          created: false,
        }) as never,
      ],
    });
    let issues: ReturnType<typeof validateContent> = [];
    expect(() => {
      issues = validateContent(repo, policy);
    }).not.toThrow();
    const rules = new Set(issues.map((i) => i.rule));
    expect(rules.has("schema.required")).toBe(true);
    expect(rules.has("link.target")).toBe(true);
    expect(rules.has("web.merkle-mismatch")).toBe(true);
  });

  it("resolves a valid parent task link even when sibling links are malformed", () => {
    const repo = emptyRepo({
      tasks: [rec("tasks/TASK-000001.md", { ...common("TASK-000001", "task"), type: "task", id: "TASK-000001" }) as never],
      findings: [{
        dir: "findings/FND-000010",
        finding: rec("findings/FND-000010/finding.md", findingData("FND-000010", {
          links: [null, 42, "x", {}, { type: "about" }, { type: "about", target: "TASK-000001" }] as unknown as FindingFrontMatter["links"],
          targets: 42 as unknown as string[],
        })),
        reviews: [],
        decisions: [],
        evidence: [],
      }],
    });
    const atlas = buildKnowledgeAtlas(repo, { outcomes: [], nodeStatuses: {}, followUps: [] });
    expect(atlas.records.get("FND-000010")?.parent_task).toBe("TASK-000001");
  });

  it("normalizes unknown string stratum on web-digest and web-topic instead of poisoning atlas lookups", () => {
    const repo = emptyRepo({
      nodes: [
        rec("web/digests/DIG-bogus-0001.md", {
          ...(common("DIG-bogus-0001", "web-digest") as unknown as CommonFrontMatter),
          type: "web-digest",
          stratum: "bogus-stratum",
          targets: [],
          themes: [],
          records: [],
          inputs_merkle_root: "0".repeat(64),
          cross_stratum_refs: [],
        }) as never,
        rec("web/topics/TOP-bogus-0001.md", {
          ...(common("TOP-bogus-0001", "web-topic") as unknown as CommonFrontMatter),
          type: "web-topic",
          stratum: "bogus-stratum",
          targets: [],
          themes: [],
          records: [],
          digests: [],
          inputs_merkle_root: "0".repeat(64),
          cross_stratum_refs: [],
        }) as never,
      ],
    });
    const atlas = buildKnowledgeAtlas(repo, { outcomes: [], nodeStatuses: {}, followUps: [] });
    expect(atlas.records.get("DIG-bogus-0001")?.stratum).toBe("core-protocol");
    expect(atlas.records.get("TOP-bogus-0001")?.stratum).toBe("core-protocol");
    expect(() => buildLeaseKnowledgeContext(atlas, {
      taskId: "TOP-bogus-0001",
      targets: [],
      pins: [],
      siteOrigin: "https://example.test",
    }, "test-boundary")).not.toThrow();
  });
});
