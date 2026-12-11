import { describe, expect, it } from "vitest";
import { indexRepo } from "../src/graph.ts";
import { checkCycles, checkDeletions, checkLinks, checkRequiredLinks } from "../src/links.ts";
import { checkPinCitations } from "../src/pins.ts";
import type { CommonFrontMatter, RecordFile } from "../src/model.ts";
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
