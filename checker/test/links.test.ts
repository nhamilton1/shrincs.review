import { describe, expect, it } from "vitest";
import { indexRepo } from "../src/graph.ts";
import { checkCycles, checkDeletions, checkLinks, checkRequiredLinks } from "../src/links.ts";
import { buildPinMap, checkNodePinCitations, checkPinCitations } from "../src/pins.ts";
import type { CommonFrontMatter, PinFrontMatter, PinRef, RecordFile } from "../src/model.ts";
import { validateContent } from "../src/validate.ts";
import { BLOB, COMMIT, bundle, common, conRec, emptyRepo, findingData, pinRec, policy, rec, reviewRec, spcRec } from "./fixtures.ts";

const node = (path: string, data: Record<string, unknown>) => rec(path, data as unknown as CommonFrontMatter);

function linkRules(nodes: RecordFile<CommonFrontMatter>[]) {
  const repo = emptyRepo({ pins: [pinRec()], nodes });
  const idx = indexRepo(repo);
  const res = checkLinks(idx, policy);
  return { rules: res.issues.map((i) => i.rule), res, idx };
}

describe("typed links (REQ-1101, REQ-1103)", () => {
  it("accepts valid links", () => {
    expect(linkRules([spcRec("root"), spcRec("a", { links: [{ type: "part-of", target: "SPC-root" }] })]).rules).toEqual([]);
  });
  it("rejects unknown link types", () => {
    expect(linkRules([conRec("a", { links: [{ type: "likes", target: "CON-b" }] }), conRec("b")]).rules).toEqual(["link.unknown-type"]);
  });
  it("rejects dangling targets", () => {
    expect(linkRules([conRec("a", { links: [{ type: "refines", target: "CON-missing" }] })]).rules).toEqual(["link.dangling"]);
  });
  it("rejects disallowed source/target types", () => {
    // instance-of is concept → concept only
    expect(linkRules([conRec("a", { links: [{ type: "instance-of", target: "SPC-root" }] }), spcRec("root")]).rules).toEqual(["link.type-mismatch"]);
    // refines must target the same type
    expect(linkRules([conRec("a", { links: [{ type: "refines", target: "SPC-root" }] }), spcRec("root")]).rules).toEqual(["link.type-mismatch"]);
  });
  it("proved-by must be declared on the proof (target end)", () => {
    const prf = node("proofs/registry/PRF-000001.md", common("PRF-000001", "proof", { links: [{ type: "proved-by", target: "SPC-root" }] }));
    expect(linkRules([spcRec("root"), prf]).rules).toEqual([]);
    const wrong = spcRec("root", { links: [{ type: "part-of", target: "PIN-R0-bip" }, { type: "proved-by", target: "PRF-000001" }] });
    const bare = node("proofs/registry/PRF-000001.md", common("PRF-000001", "proof"));
    expect(linkRules([wrong, bare]).rules).toEqual(["link.wrong-end"]);
  });
  it("rejects a link declared twice (both ends or repeated)", () => {
    const a = conRec("a", { links: [{ type: "refines", target: "CON-b" }, { type: "refines", target: "CON-b" }] });
    expect(linkRules([a, conRec("b")]).rules).toEqual(["link.duplicate"]);
  });
  it("only cites may target URLs", () => {
    expect(linkRules([conRec("a", { links: [{ type: "cites", target: "https://eprint.iacr.org/1" }] })]).rules).toEqual([]);
    expect(linkRules([conRec("a", { links: [{ type: "refines", target: "https://x.org" }] })]).rules).toEqual(["link.url-target"]);
  });
});

describe("cycles (REQ-1102)", () => {
  it("detects depends-on cycles", () => {
    const { res, idx } = linkRules([
      conRec("a", { links: [{ type: "depends-on", target: "CON-b" }] }),
      conRec("b", { links: [{ type: "depends-on", target: "CON-c" }] }),
      conRec("c", { links: [{ type: "depends-on", target: "CON-a" }] }),
    ]);
    const cycles = checkCycles(res.links, policy, idx);
    expect(cycles).toHaveLength(1);
    expect(cycles[0]?.rule).toBe("link.cycle");
    expect(cycles[0]?.message).toContain("CON-a → CON-b → CON-c → CON-a");
  });
  it("detects part-of cycles but not across types", () => {
    const { res, idx } = linkRules([
      conRec("a", { links: [{ type: "part-of", target: "CON-b" }, { type: "depends-on", target: "CON-b" }] }),
      conRec("b", { links: [{ type: "part-of", target: "CON-a" }] }),
    ]);
    expect(checkCycles(res.links, policy, idx).map((i) => i.message)).toEqual([expect.stringContaining("part-of")]);
  });
});

describe("required links (§11.4)", () => {
  const req = (nodes: RecordFile<CommonFrontMatter>[], extra = {}) => {
    const repo = emptyRepo({ pins: [pinRec()], nodes, ...extra });
    const idx = indexRepo(repo);
    return checkRequiredLinks(idx, checkLinks(idx, policy).links).map((i) => `${i.path}:${i.rule}`);
  };
  it("spec-section needs part-of", () => {
    expect(req([spcRec("a", { links: [] })])).toEqual(["graph/spec/SPC-a.md:link.required"]);
  });
  it("proof needs a proved-by declaration; explainer needs explains; question needs asks-about", () => {
    const out = req([
      node("proofs/registry/PRF-000001.md", common("PRF-000001", "proof")),
      node("explainer/modules/EXP-01-a.md", common("EXP-01-a", "explainer")),
      node("graph/questions/QST-000001.md", common("QST-000001", "question")),
    ]);
    expect(out).toHaveLength(3);
  });
  it("finding needs about; review needs exactly one reviews link to its subject", () => {
    const f = findingData("FND-000001", { links: [] });
    const r = reviewRec("FND-000001", 2, "valid", "medium", { links: [{ type: "reviews", target: "FND-000001" }] });
    const out = req([spcRec("root")], { findings: [bundle(f, [r])] });
    expect(out).toEqual(["findings/FND-000001/finding.md:link.required"]);
    const r2 = reviewRec("FND-000001", 3, "valid", "medium", { links: [] });
    expect(req([spcRec("root")], { findings: [bundle(findingData("FND-000001"), [r2])] })).toEqual([`${r2.path}:link.required`]);
  });
});

describe("pin citations (02 §7.4)", () => {
  const run = (pins: Record<string, unknown>[], baseline = "R0") => {
    const repo = emptyRepo({ pins: [pinRec()], nodes: [spcRec("a", { baseline, pins })] });
    return checkPinCitations(repo, indexRepo(repo)).map((i) => i.rule);
  };
  it("accepts a matching citation", () => {
    expect(run([{ pin: "PIN-R0-bip", path: "SHRINCS.md", blob: BLOB, permalink: `https://github.com/SHRINCS/shrincs-bip/blob/${COMMIT}/SHRINCS.md#L1` }])).toEqual([]);
  });
  it("rejects unknown pins, wrong baseline, unknown paths, blob mismatch and unpinned permalinks", () => {
    expect(run([{ pin: "PIN-R0-nope", path: "SHRINCS.md" }])).toEqual(["pin.unknown"]);
    expect(run([{ pin: "PIN-R0-bip", path: "SHRINCS.md" }], "R1")).toEqual(["pin.baseline-mismatch"]);
    expect(run([{ pin: "PIN-R0-bip", path: "other.md" }])).toEqual(["pin.path-unknown"]);
    expect(run([{ pin: "PIN-R0-bip", path: "SHRINCS.md", blob: "f".repeat(40) }])).toEqual(["pin.blob-mismatch"]);
    expect(run([{ pin: "PIN-R0-bip", path: "SHRINCS.md", permalink: "https://github.com/SHRINCS/shrincs-bip/blob/main/SHRINCS.md" }])).toEqual(["pin.permalink-commit"]);
  });
});

describe("supplementary pin citation fallback (issues #54672, #54673)", () => {
  const NET_KEY = "net-node";
  const NET_REPO = "shrincsnet/bitcoin-dev";
  const NET_COMMIT = "d8b78453361927175ce9c3c4465bd9294659f26a";
  const UTIL_CPP = "5ebd5dcd0372bc3068fd47ce5bacea12c48806e3";
  const UTIL_H = "949a2759101c7ad4691bdc708e1a248a128c9c50";
  const FLOCK_KEY = "impl-flockroot";
  const FLOCK_REPO = "starius/flockroot";
  const FLOCK_COMMIT = "246f2559e7447f2471f5b0cddfb625232b7ce00d";
  const SHRINCS_RS = "08661ffe45bae8db197291797ce9e998eda3f622";
  const TRACE_RS = "6631d3c8470292f8afeb9ffa1a84b03da745ee39";
  const OTHER = "a".repeat(40);

  const netPin = (paths: Record<string, string> = {}, extra: Partial<PinFrontMatter> = {}) =>
    pinRec(NET_KEY, { id: "PIN-R4-net-node", baseline: "R4", repo: NET_REPO, commit: NET_COMMIT, paths, ...extra });
  const flockPin = (paths: Record<string, string> = {}, extra: Partial<PinFrontMatter> = {}) =>
    pinRec(FLOCK_KEY, { id: "PIN-R4-impl-flockroot", baseline: "R4", repo: FLOCK_REPO, commit: FLOCK_COMMIT, paths, ...extra });
  const check = (pins: RecordFile<PinFrontMatter>[], refs: PinRef[]) =>
    checkNodePinCitations("graveyard/GRV-999999.md", "R4", refs, buildPinMap(pins.map((p) => p.data)))
      .map((i) => `${i.level}:${i.rule}`);

  it("resolves the four supplementary paths only for the exact key, repo, commit and path", () => {
    const net = netPin({ "src/existing.cpp": OTHER });
    const flock = flockPin();
    expect(check([net], [
      { pin: "PIN-R4-net-node", path: "src/rpc/util.cpp", blob: UTIL_CPP },
      { pin: "PIN-R4-net-node", path: "src/rpc/util.h", blob: UTIL_H },
      { pin: "PIN-R4-net-node", path: "src/rpc/util.h" },
    ])).toEqual([]);
    expect(check([flock], [
      { pin: "PIN-R4-impl-flockroot", path: "src/shrincs.rs", blob: SHRINCS_RS },
      { pin: "PIN-R4-impl-flockroot", path: "src/trace.rs", blob: TRACE_RS },
      { pin: "PIN-R4-impl-flockroot", path: "src/shrincs.rs" },
    ])).toEqual([]);
  });

  it("rejects wrong blobs for supplementary paths", () => {
    expect(check([netPin()], [{ pin: "PIN-R4-net-node", path: "src/rpc/util.cpp", blob: TRACE_RS }]))
      .toEqual(["error:pin.blob-mismatch"]);
    expect(check([flockPin()], [{ pin: "PIN-R4-impl-flockroot", path: "src/trace.rs", blob: SHRINCS_RS }]))
      .toEqual(["error:pin.blob-mismatch"]);
  });

  it("does not match another commit, key or repo", () => {
    for (const extra of [
      { commit: "f".repeat(40) },
      { key: "other-key" },
      { repo: "other/bitcoin-dev" },
    ] satisfies Partial<PinFrontMatter>[]) {
      expect(check([netPin({ "src/existing.cpp": OTHER }, extra)], [
        { pin: "PIN-R4-net-node", path: "src/rpc/util.cpp", blob: UTIL_CPP },
      ])).toEqual(["error:pin.path-unknown"]);
      expect(check([flockPin({}, extra)], [
        { pin: "PIN-R4-impl-flockroot", path: "src/shrincs.rs", blob: SHRINCS_RS },
      ])).toEqual(["error:pin.path-unknown"]);
    }
  });

  it("keeps whole-tree no-blob citations and unknown path handling unchanged", () => {
    expect(check([flockPin()], [
      { pin: "PIN-R4-impl-flockroot", path: "." },
      { pin: "PIN-R4-impl-flockroot", path: "src/other.rs" },
    ])).toEqual([]);
    expect(check([flockPin()], [
      { pin: "PIN-R4-impl-flockroot", path: ".", blob: SHRINCS_RS },
      { pin: "PIN-R4-impl-flockroot", path: "src/other.rs", blob: SHRINCS_RS },
    ])).toEqual(["error:pin.path-unknown", "error:pin.path-unknown"]);
    expect(check([netPin({ "src/existing.cpp": OTHER })], [
      { pin: "PIN-R4-net-node", path: "." },
      { pin: "PIN-R4-net-node", path: "src/other.rs", blob: UTIL_CPP },
    ])).toEqual(["error:pin.path-unknown", "error:pin.path-unknown"]);
  });

  it("never overrides explicit blobs or explicit unverified paths, and fills only exact supplementary paths under unverified directories", () => {
    const listed = netPin({ "src/rpc/util.cpp": OTHER });
    expect(check([listed], [{ pin: "PIN-R4-net-node", path: "src/rpc/util.cpp", blob: OTHER }])).toEqual([]);
    expect(check([listed], [{ pin: "PIN-R4-net-node", path: "src/rpc/util.cpp", blob: UTIL_CPP }]))
      .toEqual(["error:pin.blob-mismatch"]);
    const unverified = netPin({ "src/rpc/util.cpp": "unverified" });
    expect(check([unverified], [{ pin: "PIN-R4-net-node", path: "src/rpc/util.cpp", blob: UTIL_CPP }]))
      .toEqual(["flag:pin.blob-unverified"]);
    const directory = netPin({ "src/": "unverified" });
    expect(check([directory], [{ pin: "PIN-R4-net-node", path: "src/rpc/util.cpp", blob: UTIL_CPP }])).toEqual([]);
    expect(check([directory], [{ pin: "PIN-R4-net-node", path: "src/other.cpp", blob: UTIL_CPP }]))
      .toEqual(["flag:pin.blob-unverified"]);
  });

  const LIB_MAIN = "e33b4a62a686330f68b043e1c75ff70deeb8db71";
  const LIB_FULL = "8d3798fe60f03e12ad71669e55e1e993d7737029";
  const DECL_AWK = "f892433550476735600e45881ef055e6a5f79fbe";
  const AUDIT_TEST = "acf0e5d576322d940ee55380b26d70c51b82a820";
  const libPin = (paths: Record<string, string> = {}, extra: Partial<PinFrontMatter> = {}) =>
    pinRec("libshrincs", { id: "PIN-R4-libshrincs", baseline: "R4", repo: "SHRINCS/libshrincs", commit: LIB_MAIN, paths, ...extra });
  const fullPin = (paths: Record<string, string> = {}, extra: Partial<PinFrontMatter> = {}) =>
    pinRec("libshrincs-full", { id: "PIN-R4-libshrincs-full", baseline: "R4", repo: "SHRINCS/libshrincs", commit: LIB_FULL, paths, ...extra });

  it("verifies the two task-named libshrincs audit paths with exact key, repo, commit and path (#40686)", () => {
    expect(check([libPin({ "proof/audit/check.sh": OTHER })], [
      { pin: "PIN-R4-libshrincs", path: "proof/audit/declarations.awk", blob: DECL_AWK },
      { pin: "PIN-R4-libshrincs", path: "proof/audit/test.sh", blob: AUDIT_TEST },
    ])).toEqual([]);
    expect(check([libPin()], [
      { pin: "PIN-R4-libshrincs", path: "proof/audit/declarations.awk", blob: AUDIT_TEST },
    ])).toEqual(["error:pin.blob-mismatch"]);
    expect(check([libPin({ "proof/audit/check.sh": OTHER }, { commit: "f".repeat(40) })], [
      { pin: "PIN-R4-libshrincs", path: "proof/audit/declarations.awk", blob: DECL_AWK },
    ])).toEqual(["error:pin.path-unknown"]);
  });

  it("verifies proof/internal/ssprove/ paths only for exact pinned entries while an unverified directory remains a flag (#39365)", () => {
    const pin = fullPin({ "proof/internal/ssprove/": "unverified" });
    expect(check([pin], [
      { pin: "PIN-R4-libshrincs-full", path: "proof/internal/ssprove/fxmss/leaf/chain_pre/reduction.v", blob: "d68159d4d29f167be49c69c03c14ff32367b1670" },
      { pin: "PIN-R4-libshrincs-full", path: "proof/internal/ssprove/fxmss/theorem.v", blob: "081ee5e110f0844bff59a243c5ce9a1c3ad1a829" },
      { pin: "PIN-R4-libshrincs-full", path: "proof/internal/ssprove/wots/scheme.v", blob: "8472f55f3ae6000db4dd458df0e92fd1d029b7fe" },
      { pin: "PIN-R4-libshrincs-full", path: "proof/internal/ssprove/wots/hop/grind.v", blob: "61ac9391baaf8ad1b5b5f84215583b498fc26870" },
      { pin: "PIN-R4-libshrincs-full", path: "proof/internal/ssprove/rom/dspr_instances.v", blob: "edc900f4788c916b7ccb91176e89982961d983be" },
      { pin: "PIN-R4-libshrincs-full", path: "proof/internal/ssprove/lib/chain/core.v", blob: "0b877d256c7e4940836b4dd9baf338debcd760d3" },
    ])).toEqual([]);
    expect(check([pin], [
      { pin: "PIN-R4-libshrincs-full", path: "proof/internal/ssprove/fxmss/theorem.v", blob: "f".repeat(40) },
    ])).toEqual(["error:pin.blob-mismatch"]);
    expect(check([pin], [
      { pin: "PIN-R4-libshrincs-full", path: "proof/internal/ssprove/not-listed.v", blob: "f".repeat(40) },
    ])).toEqual(["flag:pin.blob-unverified"]);
    const explicit = fullPin({ "proof/internal/ssprove/fxmss/theorem.v": "unverified" });
    expect(check([explicit], [
      { pin: "PIN-R4-libshrincs-full", path: "proof/internal/ssprove/fxmss/theorem.v", blob: "081ee5e110f0844bff59a243c5ce9a1c3ad1a829" },
    ])).toEqual(["flag:pin.blob-unverified"]);
    for (const extra of [
      { commit: "f".repeat(40) },
      { key: "other-key" },
      { repo: "other/libshrincs" },
    ] satisfies Partial<PinFrontMatter>[]) {
      expect(check([fullPin({ "proof/internal/ssprove/": "unverified" }, extra)], [
        { pin: "PIN-R4-libshrincs-full", path: "proof/internal/ssprove/fxmss/theorem.v", blob: "081ee5e110f0844bff59a243c5ce9a1c3ad1a829" },
      ])).toEqual(["flag:pin.blob-unverified"]);
    }
  });
});

describe("deletions (REQ-1105) and uniqueness", () => {
  it("refuses to delete a linked node", () => {
    const repo = emptyRepo({ nodes: [conRec("a", { links: [{ type: "refines", target: "CON-b" }] })] });
    expect(checkDeletions(["CON-b"], indexRepo(repo)).map((i) => i.rule)).toEqual(["link.deleted-target"]);
  });
  it("reports duplicate IDs", () => {
    const repo = emptyRepo({ nodes: [conRec("a"), { ...conRec("a"), path: "graph/concepts/x/CON-a.md" }] });
    expect(indexRepo(repo).issues.map((i) => i.rule)).toEqual(["id.duplicate"]);
  });
  it("high claims by a T1 finder need operator review (OQ-15)", () => {
    const f = findingData("FND-000001", { claimed_severity: "high", agent: { tool: "t", model: "m", autonomy: "autopilot", operator_reviewed: false, protocol_version: "0.1.0" } });
    const repo = emptyRepo({ pins: [pinRec()], nodes: [spcRec("root")], findings: [bundle(f)] });
    expect(validateContent(repo, policy).map((i) => i.rule)).toContain("finding.operator-review");
    const t2 = { ...repo, governance: { ...repo.governance, exceptions: [{ id: 1, login: "a", tier: "T2" as const, reason: "r", issue: 1, granted_by: "m", granted_at: "2026-12-01", expires: "2999-01-01" }] } };
    expect(validateContent(t2, policy).map((i) => i.rule)).not.toContain("finding.operator-review");
    // Computed T2/T3 tiers from the live Task API override the governance-only T1 fallback (issue 2890).
    expect(validateContent(repo, policy, { tiers: new Map([[1, "T2"]]) }).map((i) => i.rule)).not.toContain("finding.operator-review");
    expect(validateContent(repo, policy, { tiers: new Map([[1, "T3"]]) }).map((i) => i.rule)).not.toContain("finding.operator-review");
    // An actual T1 finder is still blocked even when live tiers are provided, and so is a T0.
    expect(validateContent(repo, policy, { tiers: new Map([[1, "T1"]]) }).map((i) => i.rule)).toContain("finding.operator-review");
    expect(validateContent(repo, policy, { tiers: new Map([[1, "T0"]]) }).map((i) => i.rule)).toContain("finding.operator-review");
  });
  it("flags, without failing, a subagent the body never mentions (protocol 6.5, ADR 0024)", () => {
    const subagents = [{ model: "openai/gpt-6.1-sol", role: "cross-check" }, { model: "deepseek-v4p1-flash-1017" }];
    const con = conRec("a", { agent: { tool: "t", model: "claude-opus-5-5", autonomy: "autopilot", operator_reviewed: false, protocol_version: "0.3.0", subagents } });
    const described = { ...con, body: "## Method\n\n4. Subagent cross-check (`GPT-6.1-Sol`): agreed on H_grind; I verified it.\n" };
    const issues = validateContent(emptyRepo({ pins: [pinRec()], nodes: [spcRec("root"), described] }), policy).filter((i) => i.rule === "agent.subagent-undescribed");
    expect(issues.map((i) => [i.level, i.message.includes("deepseek-v4p1-flash-1017")])).toEqual([["flag", true]]);
  });
  it("validateContent on a small consistent repo has no errors", () => {
    const repo = emptyRepo({ pins: [pinRec()], nodes: [spcRec("root"), conRec("a")], findings: [bundle(findingData("FND-000001"), [reviewRec("FND-000001", 2, "valid")])] });
    expect(validateContent(repo, policy).filter((i) => i.level === "error")).toEqual([]);
  });
});

describe("lead decisions on pins and SPC roots (integration)", () => {
  const run = (pinPaths: Record<string, string>, ref: Record<string, unknown>) => {
    const repo = emptyRepo({ pins: [pinRec("bip", { paths: pinPaths })], nodes: [spcRec("a", { pins: [ref] })] });
    return checkPinCitations(repo, indexRepo(repo)).map((i) => `${i.level}:${i.rule}`);
  };
  it("paths under an unverified directory entry are known; blobs against unverified are flagged only", () => {
    expect(run({ "tests/": "unverified" }, { pin: "PIN-R0-bip", path: "tests/a.py" })).toEqual([]);
    expect(run({ "SHRINCS.md": "unverified" }, { pin: "PIN-R0-bip", path: "SHRINCS.md", blob: BLOB })).toEqual(["flag:pin.blob-unverified"]);
  });
  it("a root SPC with part-of its PIN- satisfies section 11.4", () => {
    const repo = emptyRepo({ pins: [pinRec()], nodes: [spcRec("shrincs-md")] });
    const idx = indexRepo(repo);
    const res = checkLinks(idx, policy);
    expect(res.issues).toEqual([]);
    expect(checkRequiredLinks(idx, res.links)).toEqual([]);
  });
});
