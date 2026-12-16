import { describe, expect, it } from "vitest";
import {
  buildKnowledgeAtlas,
  buildLocusIndex,
  classifyCuratedNode,
  classifyRecordMission,
  strataPolicy,
  type CommonFrontMatter,
  type PointsPolicy,
  type RepoContent,
} from "../src/index.ts";
import { common, policy, rec } from "./fixtures.ts";

const sp = strataPolicy(policy);
const pp = policy.points as unknown as PointsPolicy;

function implementation(id: string, pins: unknown[] = []): ReturnType<typeof rec<CommonFrontMatter>> {
  return rec(`graph/implementations/${id}.md`, common(id, "implementation", { pins }) as unknown as CommonFrontMatter);
}

function minimalRepo(nodes: ReturnType<typeof implementation>[]): RepoContent {
  return {
    root: "/tmp/test",
    baselineCurrent: "R4",
    pins: [],
    tasks: [],
    findings: [],
    reviews: [],
    decisions: [],
    leads: [],
    graveyard: [],
    nodes,
    coverage: [],
    people: [],
    governance: { maintainers: [], badges: [], exceptions: [], conflicts: [] },
  } as unknown as RepoContent;
}

describe("IMP-* stratum from pins (#50788)", () => {
  it("classifies pin-backed IMP nodes by their first pin, with a bare-ID fallback", () => {
    const cases: [ReturnType<typeof implementation>, string][] = [
      [
        implementation("IMP-bdk-hashcover", [
          { pin: "PIN-EXT-ext-bdk-hashcover", path: "src/p2mr/mod.rs", symbol: "p2mr module" },
          { pin: "PIN-EXT-ext-bdk-hashcover-miniscript", path: "src/descriptor/mr.rs" },
        ]),
        "auxiliary-apps",
      ],
      [implementation("IMP-famc-quip", [{ pin: "PIN-R1-famC-quip", path: "." }]), "auxiliary-apps"],
      [implementation("IMP-famc-quip", [{ pin: "PIN-R1-FAMC-QUIP", path: "." }]), "auxiliary-apps"],
      [implementation("IMP-net-node", [{ pin: "PIN-R1-net-node", path: "src/crypto/shrincs.cpp", symbol: "shrincs::Verify" }]), "core-consensus"],
      [implementation("IMP-net-node", [{ pin: "PIN-R1-net-node", path: "src/wallet/wallet.cpp" }]), "core-node"],
      [implementation("IMP-libshrincs", [{ pin: "PIN-R4-libshrincs", path: "impl/shrincs.c" }]), "core-protocol"],
      [implementation("IMP-famc-quip"), "auxiliary-apps"],
      [implementation("IMP-bdk-hashcover"), "core-protocol"],
    ];
    for (const [node, expected] of cases) {
      expect(classifyCuratedNode(node, sp), String(node.data.id)).toBe(expected);
    }
  });

  it("uses the graph node's pins in the locus index and mission tier while preserving multi-role paths", () => {
    const repo = minimalRepo([
      implementation("IMP-bdk-hashcover", [
        { pin: "PIN-EXT-ext-bdk-hashcover", path: "src/p2mr/mod.rs" },
        { pin: "PIN-EXT-ext-bdk-hashcover-miniscript", path: "src/descriptor/mr.rs" },
      ]),
      implementation("IMP-famc-quip", [{ pin: "PIN-R1-famC-quip", path: "." }]),
      implementation("IMP-net-node", [{ pin: "PIN-R1-net-node", path: "src/crypto/shrincs.cpp" }]),
    ]);
    const index = buildLocusIndex(repo, sp);
    expect(index.nodeMeta.get("IMP-bdk-hashcover")).toMatchObject({
      stratum: "auxiliary-apps",
      pinKeys: ["ext-bdk-hashcover", "ext-bdk-hashcover-miniscript"],
    });

    expect(classifyRecordMission({ targets: ["IMP-bdk-hashcover"], pins: [] }, index, sp, pp)).toMatchObject({
      stratum: "auxiliary-apps",
      missionTier: "auxiliary-apps",
    });
    expect(classifyRecordMission({ targets: ["IMP-famc-quip"], pins: [] }, index, sp, pp)).toMatchObject({
      stratum: "auxiliary-apps",
      missionTier: "inventory-only",
    });
    expect(
      classifyRecordMission(
        { targets: ["IMP-net-node"], pins: [{ pin: "PIN-R4-net-node", path: "src/wallet/wallet.cpp" }] },
        index,
        sp,
        pp,
      ).stratum,
    ).toBe("core-node");
    expect(
      classifyRecordMission(
        { targets: ["IMP-net-node"], pins: [{ pin: "PIN-R4-net-node", path: "src/script/interpreter.cpp" }] },
        index,
        sp,
        pp,
      ).stratum,
    ).toBe("core-consensus");
  });

  it("publishes the pin-derived IMP stratum in the knowledge atlas", () => {
    const repo = minimalRepo([
      implementation("IMP-bdk-hashcover", [{ pin: "PIN-EXT-ext-bdk-hashcover", path: "src/p2mr/mod.rs" }]),
    ]);
    const atlas = buildKnowledgeAtlas(repo, { policy });
    expect(atlas.records.get("IMP-bdk-hashcover")?.stratum).toBe("auxiliary-apps");
  });
});
