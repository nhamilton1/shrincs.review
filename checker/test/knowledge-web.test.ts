import { describe, expect, it } from "vitest";
import {
  buildKnowledgeAtlas,
  buildLeaseKnowledgeContext,
  computeInputsMerkleRoot,
  defaultContext,
  deriveAll,
  lineageTree,
  objectPoints,
  planDigestShards,
  rankGraveyardForReverification,
  reconcileLedger,
  recordContentSha256,
  validateContent,
  type CommonFrontMatter,
  type FindingBundle,
  type GraveyardFrontMatter,
  type PointsPolicy,
  type RepoContent,
  type WebDigestFrontMatter,
  type WebTopicFrontMatter,
} from "../src/index.ts";
import { BLOB, COMMIT, agent, common, findingData, pinRec, policy, rec, spcRec } from "./fixtures.ts";

function minimalRepo(overrides: Partial<RepoContent> = {}): RepoContent {
  return {
    root: "/tmp/test",
    baselineCurrent: "R1",
    pins: [
      pinRec("bip", { id: "PIN-R1-bip", baseline: "R1" }),
      pinRec("net-node", { id: "PIN-R1-net-node", key: "net-node", baseline: "R1", repo: "shrincsnet/bitcoin-dev", lane: "as-deployed" }),
      pinRec("impl-flockroot", { id: "PIN-R1-impl-flockroot", key: "impl-flockroot", baseline: "R1", repo: "starius/flockroot" }),
      pinRec("rel-golf", { id: "PIN-R1-rel-golf", key: "rel-golf", baseline: "R1", repo: "Layr-Labs/shrincs.golf" }),
    ],
    tasks: [],
    findings: [],
    reviews: [],
    decisions: [],
    leads: [],
    graveyard: [],
    nodes: [
      spcRec("fxmss", { id: "SPC-fxmss", baseline: "R1", pins: [{ pin: "PIN-R1-bip", path: "SHRINCS.md", blob: BLOB, lines: "1-30" }], links: [{ type: "part-of", target: "PIN-R1-bip" }] }),
      rec("graph/code/COD-net-node-p2mr-witness.md", common("COD-net-node-p2mr-witness", "code-location", {
        baseline: "R1",
        pins: [{ pin: "PIN-R1-net-node", path: "src/script/interpreter.cpp", blob: BLOB, lines: "10-50" }],
        links: [{ type: "part-of", target: "PIN-R1-net-node" }],
      }) as never),
      rec("graph/code/COD-net-node-rpc-tripwire.md", common("COD-net-node-rpc-tripwire", "code-location", {
        baseline: "R1",
        pins: [{ pin: "PIN-R1-net-node", path: "src/rpc/tripwire.cpp", blob: BLOB, lines: "10-50" }],
        links: [{ type: "part-of", target: "PIN-R1-net-node" }],
      }) as never),
      rec("graph/code/COD-flockroot-signer.md", common("COD-flockroot-signer", "code-location", {
        baseline: "R1",
        pins: [{ pin: "PIN-R1-impl-flockroot", path: "src/signer.rs", blob: BLOB, lines: "10-50" }],
        links: [{ type: "part-of", target: "PIN-R1-impl-flockroot" }],
      }) as never),
    ],
    coverage: [],
    people: [],
    governance: { maintainers: [{ id: 1, login: "maint", since: "2026-12-01", reason: "owner", granted_by: "self" }], badges: [], exceptions: [], conflicts: [] },
    ...overrides,
  };
}

function makeBundle(id: string, extra: Record<string, unknown> = {}): FindingBundle {
  return {
    dir: `findings/${id}`,
    finding: rec(`findings/${id}/finding.md`, findingData(id, {
      baseline: "R1",
      pins: [{ pin: "PIN-R1-bip", path: "SHRINCS.md", blob: BLOB, lines: "1-5" }],
      links: [{ type: "about", target: "SPC-fxmss" }],
      targets: ["SPC-fxmss"],
      ...extra,
    })),
    reviews: [],
    decisions: [],
    evidence: [],
  };
}

function makeGraveyard(id: string, extra: Partial<GraveyardFrontMatter> = {}) {
  return rec(`graveyard/${id}.md`, {
    ...(common(id, "graveyard") as unknown as CommonFrontMatter),
    type: "graveyard",
    kind: "null-result",
    subject: "SPC-fxmss",
    reason_code: "claim-survived",
    what_was_tried: "Checked leaf uniqueness.",
    where_it_broke: "Invariant held.",
    ...extra,
  } as GraveyardFrontMatter);
}

describe("4-stratum Locus-of-Defect attribution & Q&A connectivity", () => {
  it("separates Spec & Proofs, Core Consensus, Core Node Implementation, and Auxiliary Apps even when SPC-* is cited", () => {
    const fCore = makeBundle("FND-000001", { finding_type: "math", targets: ["SPC-fxmss"] });
    const fConsensus = makeBundle("FND-000002", {
      finding_type: "impl-bug",
      targets: ["COD-net-node-p2mr-witness", "SPC-fxmss"],
      pins: [{ pin: "PIN-R1-net-node", path: "src/script/interpreter.cpp", blob: BLOB, lines: "10-20" }],
    });
    const fNodeRpc = makeBundle("FND-000003", {
      finding_type: "impl-bug",
      targets: ["COD-net-node-rpc-tripwire", "SPC-fxmss"],
      pins: [{ pin: "PIN-R1-net-node", path: "src/rpc/tripwire.cpp", blob: BLOB, lines: "10-20" }],
    });
    const fLib = makeBundle("FND-000004", {
      finding_type: "impl-bug",
      targets: ["COD-flockroot-signer", "SPC-fxmss"],
      pins: [{ pin: "PIN-R1-impl-flockroot", path: "src/signer.rs", blob: BLOB, lines: "10-20" }],
    });
    const fAccessory = makeBundle("FND-000005", {
      finding_type: "impl-bug",
      targets: ["SPC-fxmss"],
      pins: [
        { pin: "PIN-R1-rel-golf", path: "c1run.c", blob: BLOB, lines: "1-5" },
        { pin: "PIN-R1-bip", path: "SHRINCS.md", blob: BLOB, lines: "1-5" },
      ],
    });
    const fNodePinOnly = makeBundle("FND-000006", {
      finding_type: "impl-bug",
      targets: ["PIN-R1-net-node"],
      pins: [{ pin: "PIN-R1-net-node", path: "src/policy/policy.cpp", blob: BLOB, lines: "80-98" }],
      links: [{ type: "cites", target: "FND-000003" }],
    });

    const repo = minimalRepo({ findings: [fCore, fConsensus, fNodeRpc, fLib, fAccessory, fNodePinOnly] });
    const atlas = buildKnowledgeAtlas(repo, { policy });

    expect(atlas.records.get("FND-000001")?.stratum).toBe("core-protocol");
    expect(atlas.records.get("FND-000002")?.stratum).toBe("core-consensus");
    expect(atlas.records.get("FND-000003")?.stratum).toBe("core-node");
    expect(atlas.records.get("FND-000004")?.stratum).toBe("auxiliary-apps");
    expect(atlas.records.get("FND-000005")?.stratum).toBe("auxiliary-apps");
    expect(atlas.records.get("FND-000006")?.stratum).toBe("core-node");

    expect(atlas.strata["core-protocol"].counts.findings).toBe(1);
    expect(atlas.strata["core-consensus"].counts.findings).toBe(1);
    expect(atlas.strata["core-node"].counts.findings).toBe(2);
    expect(atlas.strata["auxiliary-apps"].counts.findings).toBe(2);

    // Explicit ticket-to-ticket cites edge is indexed
    expect(atlas.edgesOut.get("FND-000006")?.some((e) => e.to === "FND-000003" && e.relation === "cites-ticket")).toBe(true);
  });

  it("backfills TASK-* -> GRV-* Q&A edges from summary text and links", () => {
    const task1 = rec("tasks/TASK-026276.md", {
      ...(common("TASK-026276", "task") as unknown as CommonFrontMatter),
      type: "task",
      kind: "lead-research",
      targets: ["COD-flockroot-signer"],
      skill_track: "engineering",
      min_tier: "T1",
      tools_needed: ["none"],
      slots: 1,
      priority: 50,
      points_basis: "by-outcome",
      scope: "Check FORS indices.",
      deliverable: "PR",
      source: "maintainer",
      created_by_pr: "seed",
      scope_author_maintainer: false,
    });
    const grv1 = makeGraveyard("GRV-020004", {
      subject: "COD-flockroot-signer",
      summary: "Answer to TASK-026276. FORS indices stay in 32-bit words.",
    });
    const repo = minimalRepo({ tasks: [task1 as never], graveyard: [grv1] });
    const atlas = buildKnowledgeAtlas(repo, { policy });
    expect(atlas.records.get("GRV-020004")?.parent_task).toBe("TASK-026276");
    expect(atlas.edgesOut.get("TASK-026276")?.some((e) => e.to === "GRV-020004" && e.relation === "spawned-null-result")).toBe(true);
  });
});

describe("Graveyard upgrade guardrail amnesty & Merkle staleness", () => {
  it("grants full point amnesty (zero clawback) when GRV-* is promoted_to_finding, while dirtying Merkle rollups", () => {
    const grv1 = makeGraveyard("GRV-000001", { authors: [42] });
    const fnd1 = makeBundle("FND-000010", { authors: [99] });
    const repoBefore = minimalRepo({ findings: [fnd1], graveyard: [grv1] });
    const ctx = defaultContext(policy, repoBefore);
    const pp = policy.points as unknown as PointsPolicy;

    // 1. Before upgrade: GRV-000001 is accepted and pays 100 cp to author 42
    const derivedBefore = deriveAll(repoBefore, ctx);
    expect(derivedBefore.nodes["GRV-000001"]).toBe("accepted");
    const ledgerBefore = objectPoints(repoBefore, ctx, pp);
    expect(ledgerBefore.find((e) => e.subject === "GRV-000001" && e.person === 42)?.centipoints).toBe(60);

    // Build an authored TOP-* node referencing FND-000010 and GRV-000001
    const atlasBefore = buildKnowledgeAtlas(repoBefore, { policy, ctx, computeAllShas: true });
    const inputs = [
      { id: "FND-000010", sha256: atlasBefore.records.get("FND-000010")!.sha256, state: atlasBefore.records.get("FND-000010")!.state, severity: atlasBefore.records.get("FND-000010")!.severity! },
      { id: "GRV-000001", sha256: atlasBefore.records.get("GRV-000001")!.sha256, state: atlasBefore.records.get("GRV-000001")!.state },
    ];
    const rootHash = computeInputsMerkleRoot(inputs);
    const topRec = rec<WebTopicFrontMatter>(
      "web/topics/TOP-core-protocol-fxmss.md",
      {
        ...(common("TOP-core-protocol-fxmss", "web-topic") as unknown as CommonFrontMatter),
        type: "web-topic",
        stratum: "core-protocol",
        targets: ["SPC-fxmss"],
        themes: ["fxmss-uniqueness"],
        inputs_merkle_root: rootHash,
        records: inputs,
        links: [{ type: "about", target: "SPC-fxmss" }],
      },
      "## Scope\nFXMSS leaf checks.\n\n## What breaks\n- Leaf collision issue under shared structure [FND-000010].\n\n## What holds\n- Leaf uniqueness held in single batch [GRV-000001].\n",
    );

    const repoWithTop = minimalRepo({ findings: [fnd1], graveyard: [grv1], nodes: [...repoBefore.nodes, topRec as never] });
    const validIssues = validateContent(repoWithTop, policy);
    expect(validIssues.filter((i) => i.level === "error" && i.path.startsWith("web/"))).toEqual([]);
    const atlasFresh = buildKnowledgeAtlas(repoWithTop, { policy });
    expect(atlasFresh.webFreshness.get("TOP-core-protocol-fxmss")?.fresh).toBe(true);

    // 2. Owner's separate model track upgrades GRV-000001 -> FND-000010
    const grvPromoted = makeGraveyard("GRV-000001", { authors: [42], promoted_to_finding: "FND-000010" });
    const repoAfter = minimalRepo({ findings: [fnd1], graveyard: [grvPromoted], nodes: [...repoBefore.nodes, topRec as never] });
    const derivedAfter = deriveAll(repoAfter, defaultContext(policy, repoAfter));

    // Derived status becomes deprecated so it drops out of active "What Holds"
    expect(derivedAfter.nodes["GRV-000001"]).toBe("deprecated");

    // AMNESTY: reconcileLedger produces ZERO clawbacks, reversals or object-rejected penalties against author 42!
    const ledgerAfter = objectPoints(repoAfter, defaultContext(policy, repoAfter), pp);
    expect(ledgerAfter.find((e) => e.subject === "GRV-000001" && e.person === 42)?.centipoints).toBe(60);
    expect(ledgerAfter.some((e) => e.event === "object-rejected")).toBe(false);
    expect(reconcileLedger(ledgerBefore, ledgerAfter, pp.version)).toEqual([]);

    // MERKLE DIRTYING: TOP-core-protocol-fxmss is automatically flagged stale & needs_refresh without breaking main CI with hard errors!
    const atlasStale = buildKnowledgeAtlas(repoAfter, { policy });
    const freshAfter = atlasStale.webFreshness.get("TOP-core-protocol-fxmss")!;
    expect(freshAfter.fresh).toBe(false);
    expect(freshAfter.needs_refresh).toBe(true);
    expect(freshAfter.dirty_records[0]?.reason).toBe("graveyard-upgraded");
    expect(atlasStale.strata["core-protocol"].counts.graveyard_active_holds).toBe(0);
    expect(atlasStale.strata["core-protocol"].counts.graveyard_upgraded_amnesty).toBe(1);

    const driftIssues = validateContent(repoAfter, policy);
    expect(driftIssues.filter((i) => i.level === "error" && i.path.startsWith("web/"))).toEqual([]);
    expect(driftIssues.some((i) => i.rule === "web.stale-merkle" && i.level === "flag")).toBe(true);
    expect(driftIssues.some((i) => i.rule === "web.stale-citation" && i.level === "flag")).toBe(true);

    // Lineage links GRV-000001 -> FND-000010
    const tree = lineageTree(atlasStale, "GRV-000001", 2);
    expect(tree?.descendants.some((c) => c.id === "FND-000010" && c.relation_from_parent === "amnesty-upgraded-to")).toBe(true);
  });

  it("rejects uncited claims, hallucinated IDs, and cross-stratum records without cross_stratum_refs", () => {
    const fCore = makeBundle("FND-000001", { targets: ["SPC-fxmss"] });
    const fLib = makeBundle("FND-000004", {
      finding_type: "impl-bug",
      targets: ["COD-flockroot-signer"],
      pins: [{ pin: "PIN-R1-impl-flockroot", path: "src/signer.rs", blob: BLOB, lines: "10-20" }],
    });
    const baseRepo = minimalRepo({ findings: [fCore, fLib] });
    const badDig = rec<WebDigestFrontMatter>(
      "web/digests/DIG-000001.md",
      {
        ...(common("DIG-000001", "web-digest") as unknown as CommonFrontMatter),
        type: "web-digest",
        stratum: "core-protocol",
        targets: ["SPC-fxmss"],
        themes: ["fxmss"],
        inputs_merkle_root: "0".repeat(64),
        records: [
          { id: "FND-000001", sha256: recordContentSha256(fCore.finding), state: "in-review", severity: "medium" },
          { id: "FND-000004", sha256: recordContentSha256(fLib.finding), state: "in-review", severity: "medium" },
        ],
        links: [{ type: "about", target: "SPC-fxmss" }],
      },
      "## What breaks\n- Uncited claim without brackets.\n- Hallucinated [FND-999999].\n",
    );
    const repo = minimalRepo({ findings: [fCore, fLib], nodes: [...baseRepo.nodes, badDig as never] });
    const rules = validateContent(repo, policy).map((i) => i.rule);
    expect(rules).toContain("web.stratum-boundary");
    expect(rules).toContain("web.uncited-claim");
    expect(rules).toContain("web.undeclared-citation");
  });

  it("ranks graveyard candidates core-first and builds lease knowledge context", () => {
    const grvCore = makeGraveyard("GRV-000001", { subject: "SPC-fxmss" });
    const grvLib = makeGraveyard("GRV-000002", {
      subject: "COD-flockroot-signer",
      pins: [{ pin: "PIN-R1-impl-flockroot", path: "src/signer.rs", blob: BLOB, lines: "10-20" }],
    });
    const fCore = makeBundle("FND-000001", { targets: ["SPC-fxmss"] });
    const repo = minimalRepo({ findings: [fCore], graveyard: [grvLib, grvCore] });
    const atlas = buildKnowledgeAtlas(repo, { policy });

    const ranked = rankGraveyardForReverification(repo, atlas);
    expect(ranked.map((r) => r.id)).toEqual(["GRV-000001", "GRV-000002"]);

    const shards = planDigestShards(atlas);
    expect(shards.length).toBeGreaterThanOrEqual(2);

    const kctx = buildLeaseKnowledgeContext(atlas, {
      taskId: "TASK-000001",
      targets: ["SPC-fxmss"],
      pins: ["PIN-R1-bip"],
      siteOrigin: "https://shrincs.review",
    }, "BND");
    expect(kctx.stratum).toBe("core-protocol");
    expect((kctx.prior_breaks as unknown[]).length).toBe(1);
    expect((kctx.prior_holds as unknown[]).length).toBe(1);
    expect(kctx.total_holds).toBe(1);

    // Uncovered target must fall back to atlas_map instead of blind topic_synthesis (#37199).
    const uncoveredCtx = buildLeaseKnowledgeContext(atlas, {
      taskId: "TASK-000099",
      targets: ["SPC-uncovered-target"],
      pins: ["PIN-R1-bip"],
      siteOrigin: "https://shrincs.review",
    }, "BND");
    const calls = uncoveredCtx.recommended_mcp_calls as { tool: string; args: Record<string, unknown> }[];
    expect(calls.some((c) => c.tool === "topic_synthesis")).toBe(false);
    expect(calls[0]).toEqual({ tool: "atlas_map", args: { stratum: "core-protocol" } });
    expect(calls.some((c) => c.tool === "context_pack" && c.args.target === "SPC-uncovered-target")).toBe(true);
  });

  it("sorts cluster hold_ids newest-first, caps lease prior_holds at the 5 newest, and exposes accurate total_holds", () => {
    const holds = [
      makeGraveyard("GRV-025732", { subject: "SPC-fxmss", created: "2026-12-10" }),
      makeGraveyard("GRV-025734", { subject: "SPC-fxmss", created: "2026-12-11" }),
      makeGraveyard("GRV-025738", { subject: "SPC-fxmss", created: "2026-12-12" }),
      makeGraveyard("GRV-025741", { subject: "SPC-fxmss", created: "2026-12-13" }),
      makeGraveyard("GRV-026187", { subject: "SPC-fxmss", created: "2026-12-15T09:59:00Z" }),
      makeGraveyard("GRV-026196", { subject: "SPC-fxmss", created: "2026-12-15T09:59:00Z" }),
      makeGraveyard("GRV-028417", { subject: "SPC-fxmss", created: "2026-12-15T15:01:00Z" }),
      // Promoted/superseded hold must be excluded from active holds and total_holds
      makeGraveyard("GRV-029000", { subject: "SPC-fxmss", created: "2026-12-16", promoted_to_finding: "FND-000001" }),
    ];
    const repo = minimalRepo({ findings: [makeBundle("FND-000001", { targets: ["SPC-fxmss"] })], graveyard: holds });
    const atlas = buildKnowledgeAtlas(repo, { policy });

    const topicId = atlas.topicsByTarget.get("SPC-fxmss")?.[0];
    expect(topicId).toBeDefined();
    const topic = atlas.topics.get(topicId!)!;
    // buildClusterStats sorts hold_ids newest-first (created desc, then ID desc)
    expect(topic.hold_ids).toEqual([
      "GRV-028417",
      "GRV-026196",
      "GRV-026187",
      "GRV-025741",
      "GRV-025738",
      "GRV-025734",
      "GRV-025732",
    ]);

    const kctx = buildLeaseKnowledgeContext(atlas, {
      taskId: "TASK-910246",
      targets: ["SPC-fxmss"],
      pins: ["PIN-R1-bip"],
      siteOrigin: "https://shrincs.review",
    }, "BND");
    const priorHolds = kctx.prior_holds as { id: string }[];
    expect(priorHolds.map((h) => h.id)).toEqual([
      "GRV-028417",
      "GRV-026196",
      "GRV-026187",
      "GRV-025741",
      "GRV-025738",
    ]);
    expect(priorHolds.map((h) => h.id)).not.toContain("GRV-025734");
    expect(priorHolds.map((h) => h.id)).not.toContain("GRV-025732");
    expect(kctx.total_holds).toBe(7);
  });

  it("surfaces multi-target GRV-* holds on secondary targets and ranks direct matches ahead of general topic holds", () => {
    const spcSecondary = spcRec("wots", {
      id: "SPC-wots",
      baseline: "R1",
      pins: [{ pin: "PIN-R1-bip", path: "SHRINCS.md", blob: BLOB, lines: "31-60" }],
      links: [{ type: "part-of", target: "PIN-R1-bip" }],
    });
    // Multi-target GRV whose primaryTarget is COD-net-node-p2mr-witness (core-consensus),
    // with a secondary about link to SPC-wots (core-protocol) — not in any SPC-wots topic.
    const crossBucketGrv = makeGraveyard("GRV-026187", {
      subject: "COD-net-node-p2mr-witness",
      pins: [{ pin: "PIN-R1-net-node", path: "src/script/interpreter.cpp", blob: BLOB, lines: "10-20" }],
      links: [{ type: "about", target: "SPC-wots" }],
      created: "2026-12-14",
    });
    // General hold only on SPC-fxmss, with a newer created date
    const generalOnlyGrv = makeGraveyard("GRV-028999", {
      subject: "SPC-fxmss",
      created: "2026-12-15",
    });

    // 1. Cross-bucket multi-target GRV: primaryTarget buckets it in core-consensus (not in SPC-wots matchedTopics),
    //    yet it must still appear in prior_holds when a lease targets its secondary target SPC-wots.
    const repoDet = minimalRepo({
      nodes: [...minimalRepo().nodes, spcSecondary],
      graveyard: [crossBucketGrv, generalOnlyGrv],
    });
    const atlasDet = buildKnowledgeAtlas(repoDet, { policy });
    expect(atlasDet.topicsByTarget.get("SPC-wots") ?? []).toEqual([]);
    const kctxDet = buildLeaseKnowledgeContext(atlasDet, {
      taskId: "TASK-910247",
      targets: ["SPC-wots"],
      pins: ["PIN-R1-bip"],
      siteOrigin: "https://shrincs.review",
    }, "BND");
    expect((kctxDet.prior_holds as { id: string }[]).map((h) => h.id)).toEqual(["GRV-026187"]);
    expect(kctxDet.total_holds).toBe(1);

    // 2. Shared authored TOP-* spanning both SPC-fxmss and SPC-wots: direct lookupTargets match (GRV-026188)
    //    must rank ahead of general topic hold (GRV-028999) even though GRV-028999 is newer.
    const sameStratumMultiGrv = makeGraveyard("GRV-026188", {
      subject: "SPC-fxmss",
      links: [{ type: "about", target: "SPC-wots" }],
      created: "2026-12-14",
    });
    const topShared = rec<WebTopicFrontMatter>(
      "web/topics/TOP-core-protocol-shared.md",
      {
        ...(common("TOP-core-protocol-shared", "web-topic") as unknown as CommonFrontMatter),
        type: "web-topic",
        stratum: "core-protocol",
        targets: ["SPC-fxmss", "SPC-wots"],
        themes: ["fxmss-wots"],
        inputs_merkle_root: "0".repeat(64),
        records: [
          { id: "GRV-026188", sha256: recordContentSha256(sameStratumMultiGrv), state: "accepted" },
          { id: "GRV-028999", sha256: recordContentSha256(generalOnlyGrv), state: "accepted" },
        ],
        links: [{ type: "about", target: "SPC-wots" }],
      },
      "## Scope\nShared topic.\n\n## What holds\n- [GRV-026188]\n- [GRV-028999]\n",
    );
    const repoAuthored = minimalRepo({
      nodes: [...minimalRepo().nodes, spcSecondary, topShared as never],
      graveyard: [sameStratumMultiGrv, generalOnlyGrv],
    });
    const atlasAuthored = buildKnowledgeAtlas(repoAuthored, { policy });
    const kctxAuthored = buildLeaseKnowledgeContext(atlasAuthored, {
      taskId: "TASK-910248",
      targets: ["SPC-wots"],
      pins: ["PIN-R1-bip"],
      siteOrigin: "https://shrincs.review",
    }, "BND");
    expect((kctxAuthored.prior_holds as { id: string }[]).map((h) => h.id)).toEqual(["GRV-026188", "GRV-028999"]);
    expect(kctxAuthored.total_holds).toBe(2);
  });

  it("threads live designations through validateContent into validateKnowledgeWeb for stale-merkle and stale-citation checks", () => {
    const fnd1 = makeBundle("FND-000010", { authors: [99] });
    const grv1 = makeGraveyard("GRV-000001", { authors: [42] });
    const repoBase = minimalRepo({ findings: [fnd1], graveyard: [grv1] });
    const atlasBase = buildKnowledgeAtlas(repoBase, { policy, computeAllShas: true });
    const inputs = [
      { id: "FND-000010", sha256: atlasBase.records.get("FND-000010")!.sha256, state: "in-review", severity: "medium" as const },
      { id: "GRV-000001", sha256: atlasBase.records.get("GRV-000001")!.sha256, state: "accepted" },
    ];
    const topRec = rec<WebTopicFrontMatter>(
      "web/topics/TOP-core-protocol-fxmss.md",
      {
        ...(common("TOP-core-protocol-fxmss", "web-topic") as unknown as CommonFrontMatter),
        type: "web-topic",
        stratum: "core-protocol",
        targets: ["SPC-fxmss"],
        themes: ["fxmss"],
        inputs_merkle_root: computeInputsMerkleRoot(inputs),
        records: inputs,
        links: [{ type: "about", target: "SPC-fxmss" }],
      },
      "## Scope\nFXMSS checks.\n\n## What breaks\n- Leaf collision issue [FND-000010].\n\n## What holds\n- Leaf uniqueness held [GRV-000001].\n",
    );
    const repo = minimalRepo({ findings: [fnd1], graveyard: [grv1], nodes: [...repoBase.nodes, topRec as never] });

    // Without live designations, FND-000010 is still in-review so TOP is fresh.
    const withoutDes = validateContent(repo, policy);
    expect(withoutDes.some((i) => i.rule === "web.stale-merkle")).toBe(false);
    expect(withoutDes.some((i) => i.rule === "web.stale-citation")).toBe(false);

    // With a live refuting designation, FND-000010 derives as refuted and both staleness flags fire.
    const designations = new Map([
      [
        "FND-000010",
        {
          object: "FND-000010",
          verdict: "invalid" as const,
          severity: null,
          duplicate_of: null,
          effect: "decides" as const,
          confirmed: true,
          at: "2026-12-15T00:00:00Z",
        },
      ],
    ]);
    const withDes = validateContent(repo, policy, { designations });
    expect(withDes.filter((i) => i.level === "error" && i.path.startsWith("web/"))).toEqual([]);
    expect(withDes.some((i) => i.rule === "web.stale-merkle" && i.level === "flag")).toBe(true);
    expect(withDes.some((i) => i.rule === "web.stale-citation" && i.level === "flag")).toBe(true);
  });
});
