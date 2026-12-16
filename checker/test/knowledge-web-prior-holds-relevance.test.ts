import { describe, expect, it } from "vitest";
import {
  buildKnowledgeAtlas,
  buildLeaseKnowledgeContext,
  recordContentSha256,
  type CommonFrontMatter,
  type FindingBundle,
  type GraveyardFrontMatter,
  type RepoContent,
  type WebTopicFrontMatter,
} from "../src/index.ts";
import { BLOB, common, findingData, pinRec, policy, rec, spcRec } from "./fixtures.ts";

function minimalRepo(overrides: Partial<RepoContent> = {}): RepoContent {
  return {
    root: "/tmp/test",
    baselineCurrent: "R1",
    pins: [pinRec("bip", { id: "PIN-R1-bip", baseline: "R1" })],
    tasks: [],
    findings: [],
    reviews: [],
    decisions: [],
    leads: [],
    graveyard: [],
    nodes: [
      spcRec("fxmss", {
        id: "SPC-fxmss",
        baseline: "R1",
        pins: [{ pin: "PIN-R1-bip", path: "SHRINCS.md", blob: BLOB, lines: "1-30" }],
        links: [{ type: "part-of", target: "PIN-R1-bip" }],
      }),
      spcRec("wots", {
        id: "SPC-wots",
        baseline: "R1",
        pins: [{ pin: "PIN-R1-bip", path: "SHRINCS.md", blob: BLOB, lines: "31-60" }],
        links: [{ type: "part-of", target: "PIN-R1-bip" }],
      }),
    ],
    coverage: [],
    people: [],
    governance: { maintainers: [{ id: 1, login: "maint", since: "2026-12-01", reason: "owner", granted_by: "self" }], badges: [], exceptions: [], conflicts: [] },
    ...overrides,
  };
}

function makeTask(id: string, title: string, summary: string, targets: string[]) {
  return rec(`tasks/${id}.md`, {
    ...(common(id, "task") as unknown as CommonFrontMatter),
    type: "task",
    kind: "lead-research",
    title,
    summary,
    targets,
    skill_track: "engineering",
    min_tier: "T1",
    tools_needed: ["none"],
    slots: 1,
    priority: 50,
    points_basis: "by-outcome",
    scope: "Check the lemma.",
    deliverable: "PR",
    source: "maintainer",
    created_by_pr: "seed",
    scope_author_maintainer: false,
  });
}

function makeGraveyard(id: string, extra: Partial<GraveyardFrontMatter> = {}) {
  return rec(`graveyard/${id}.md`, {
    ...(common(id, "graveyard") as unknown as CommonFrontMatter),
    type: "graveyard",
    kind: "null-result",
    subject: "SPC-fxmss",
    reason_code: "claim-survived",
    what_was_tried: "Checked invariant.",
    where_it_broke: "Invariant held.",
    ...extra,
  } as GraveyardFrontMatter);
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

describe("lease knowledge_context prior_holds relevance ranking", () => {
  it("ranks question-relevant direct holds ahead of newer unrelated holds before the 5-item truncation", () => {
    const task = makeTask(
      "TASK-043555",
      "Question: Does fors_oopen_resolve enforce query-budget caps on open_pre.opened_loc?",
      "OpenPRE opening cap check for FORS slots.",
      ["SPC-fxmss"],
    );
    const relevantOld = makeGraveyard("GRV-030511", {
      subject: "SPC-fxmss",
      title: "Null result: opened_loc has no query-budget cap in fors_oopen_resolve",
      summary: "OpenPRE opened_loc is checked only by membership and never by length.",
      created: "2026-12-15",
    });
    const newer = Array.from({ length: 6 }, (_, i) =>
      makeGraveyard(`GRV-04000${i}`, {
        subject: "SPC-fxmss",
        title: `Null result: unrelated WOTS checksum variant ${i}`,
        summary: "Checksum arithmetic held for this unrelated parameter.",
        created: `2026-12-16T0${i}:00:00Z`,
      }),
    );
    const atlas = buildKnowledgeAtlas(minimalRepo({ tasks: [task as never], graveyard: [relevantOld, ...newer] }), { policy });

    const kctx = buildLeaseKnowledgeContext(atlas, {
      taskId: "TASK-043555",
      targets: ["SPC-fxmss"],
      pins: ["PIN-R1-bip"],
      siteOrigin: "https://shrincs.review",
    }, "BND");
    const ids = (kctx.prior_holds as { id: string }[]).map((h) => h.id);
    expect(ids).toHaveLength(5);
    expect(ids[0]).toBe("GRV-030511");
    expect(ids.slice(1)).toEqual(["GRV-040005", "GRV-040004", "GRV-040003", "GRV-040002"]);
    expect(kctx.total_holds).toBe(7);
  });

  it("keeps target-direct holds ahead of incidental topic holds even when the topic hold matches the question more", () => {
    const task = makeTask(
      "TASK-043556",
      "Question: opened_loc query-budget cap in open_pre",
      "Does opened_loc enforce a query-budget cap?",
      ["SPC-wots"],
    );
    const directHold = makeGraveyard("GRV-030001", {
      subject: "SPC-wots",
      title: "Null result: unrelated direct check",
      summary: "Direct target result.",
      created: "2026-12-14",
    });
    const incidentalTopicHold = makeGraveyard("GRV-030002", {
      subject: "SPC-fxmss",
      title: "Null result: opened_loc query-budget cap in open_pre",
      summary: "Mentions opened_loc and query budget repeatedly.",
      created: "2026-12-15",
    });
    const top = rec<WebTopicFrontMatter>(
      "web/topics/TOP-core-protocol-shared.md",
      {
        ...(common("TOP-core-protocol-shared", "web-topic") as unknown as CommonFrontMatter),
        type: "web-topic",
        stratum: "core-protocol",
        targets: ["SPC-fxmss", "SPC-wots"],
        themes: ["fxmss-wots"],
        inputs_merkle_root: "0".repeat(64),
        records: [
          { id: "GRV-030001", sha256: recordContentSha256(directHold), state: "accepted" },
          { id: "GRV-030002", sha256: recordContentSha256(incidentalTopicHold), state: "accepted" },
        ],
        links: [{ type: "about", target: "SPC-wots" }],
      },
      "## Scope\nShared topic.\n\n## What holds\n- [GRV-030001]\n- [GRV-030002]\n",
    );
    const repo = minimalRepo({
      tasks: [task as never],
      graveyard: [directHold, incidentalTopicHold],
      nodes: [...minimalRepo().nodes, top as never],
    });
    const atlas = buildKnowledgeAtlas(repo, { policy });

    const kctx = buildLeaseKnowledgeContext(atlas, {
      taskId: "TASK-043556",
      targets: ["SPC-wots"],
      pins: ["PIN-R1-bip"],
      siteOrigin: "https://shrincs.review",
    }, "BND");
    expect((kctx.prior_holds as { id: string }[]).map((h) => h.id)).toEqual(["GRV-030001", "GRV-030002"]);
  });

  it("uses the reviewed finding subject text when a lease task only names the finding", () => {
    const finding = makeBundle("FND-000010", {
      title: "Short finding title",
      summary: "opened_loc query-budget cap in open_pre",
    });
    const task = rec("tasks/TASK-043557.md", {
      ...(common("TASK-043557", "task") as unknown as CommonFrontMatter),
      type: "task",
      kind: "finding-review",
      title: "Review finding FND-000010",
      summary: "Review the scoped finding.",
      targets: ["SPC-fxmss"],
      skill_track: "engineering",
      min_tier: "T1",
      tools_needed: ["none"],
      slots: 1,
      priority: 50,
      points_basis: "by-outcome",
      scope: "Review.",
      deliverable: "PR",
      source: "maintainer",
      created_by_pr: "seed",
      scope_author_maintainer: false,
      subject: "FND-000010",
    });
    const relevantOld = makeGraveyard("GRV-030511", {
      subject: "SPC-fxmss",
      title: "Null result: opened_loc query-budget cap",
      summary: "OpenPRE membership check.",
      created: "2026-12-14",
    });
    const newerUnrelated = makeGraveyard("GRV-040099", {
      subject: "SPC-fxmss",
      title: "Null result: unrelated checksum",
      summary: "Checksum arithmetic.",
      created: "2026-12-16",
    });
    const atlas = buildKnowledgeAtlas(
      minimalRepo({ tasks: [task as never], findings: [finding], graveyard: [relevantOld, newerUnrelated] }),
      { policy },
    );

    const kctx = buildLeaseKnowledgeContext(atlas, {
      taskId: "TASK-043557",
      targets: ["SPC-fxmss"],
      pins: ["PIN-R1-bip"],
      subject: "FND-000010",
      siteOrigin: "https://shrincs.review",
    }, "BND");
    expect((kctx.prior_holds as { id: string }[]).map((h) => h.id)[0]).toBe("GRV-030511");
  });
});
