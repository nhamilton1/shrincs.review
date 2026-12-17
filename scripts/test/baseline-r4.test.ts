// Baseline R4 (ADR 0046): promotes SHRINCS/libshrincs (handwritten C WOTS+C + Rocq 9.2 VST & SSProve proofs)
// to a Tier-1 primary cross-review target with 42 verified blobs, companion tutorial/hgrind/full-SHRINCS pins,
// 21 COD-libshrincs-* graph nodes, and 20 cross-review tasks (TASK-032001..TASK-032020).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { buildPinMap, checkNodePinCitations, parseFrontMatter, validateRecord, type PinFrontMatter, type RecordFile, type TaskFrontMatter } from "../../checker/src/index.ts";

const root = join(import.meta.dirname, "..", "..");
function loadRecords<F>(base: string, re: RegExp): RecordFile<F>[] {
  const out: RecordFile<F>[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const p = join(dir, ent.name);
      if (ent.isSymbolicLink() ? statSync(p).isDirectory() : ent.isDirectory()) walk(p);
      else if (re.test(ent.name)) {
        const rel = relative(root, p).split("\\").join("/");
        const { data, body } = parseFrontMatter(readFileSync(p, "utf8"), rel);
        out.push({ path: rel, data: data as unknown as F, body });
      }
    }
  };
  walk(base);
  return out;
}

const baselineCurrent = readFileSync(join(root, "baseline", "CURRENT"), "utf8").trim();
const pins = loadRecords<PinFrontMatter>(join(root, "baseline"), /^PIN-R\d+-.+\.md$/);
const r4 = new Map(pins.filter((p) => p.data.baseline === "R4").map((p) => [p.data.key, p]));
const r3Keys = pins.filter((p) => p.data.baseline === "R3").map((p) => p.data.key);
const pin = (k: string) => r4.get(k)!.data;

const LIB_MAIN = "e33b4a62a686330f68b043e1c75ff70deeb8db71";
const LIB_TUT = "0c572e747430af5a4fa7ddd7d3089fdffeb59d7d";
const LIB_HGRIND = "db679c5747bb63d21c9f4e6859b92b4729a0b672";
const LIB_FULL = "8d3798fe60f03e12ad71669e55e1e993d7737029";

describe("baseline R4 (ADR 0046 — libshrincs primary cross-review target)", () => {
  it("is current, preserves R0/R1/R2/R3, carries all 33 R3 keys plus 3 new libshrincs companion pins, and validates cleanly", () => {
    expect(baselineCurrent).toBe("R4");
    expect(r3Keys).toHaveLength(33);
    for (const k of r3Keys) expect(r4.has(k), k).toBe(true);
    for (const k of ["libshrincs", "libshrincs-tutorial", "libshrincs-hgrind", "libshrincs-full"]) {
      expect(r4.has(k), k).toBe(true);
      expect(pin(k).tier).toBe("Tier-1");
    }
    expect(r4.size).toBe(36);
    for (const p of r4.values()) {
      expect(p.path).toBe(`baseline/R4/${p.data.id}.md`);
      expect(p.data.date_pinned).toBe("2026-12-14");
      expect(p.data.changed_since_previous, p.data.id).toBeTruthy();
      expect(validateRecord("baseline-pin", p).filter((i) => i.level === "error"), p.path).toEqual([]);
    }
  });

  it("promotes PIN-R4-libshrincs with 42 verified C/Rocq/audit/test blobs and pins tutorial, hgrind PR 1 and ssprove/shrincs-rom", () => {
    const lib = pin("libshrincs");
    expect(lib.repo).toBe("SHRINCS/libshrincs");
    expect(lib.commit).toBe(LIB_MAIN);
    const verifiedPaths = Object.entries(lib.paths).filter(([k, v]) => !k.endsWith("/") && v !== "unverified");
    expect(verifiedPaths.length).toBeGreaterThanOrEqual(42);
    for (const p of ["include/shrincs.h", "src/wots.c", "src/thash.c", "src/sha256.c", "proof/spec.v", "proof/contracts.v", "proof/games.v", "proof/schemes.v", "proof/theorem.v", "proof/audit/check.sh", "test/ctgrind/ctgrind.c"]) {
      expect(lib.paths[p], p).toMatch(/^[0-9a-f]{40}$/);
    }
    expect(pin("libshrincs-tutorial").commit).toBe(LIB_TUT);
    expect(pin("libshrincs-tutorial").paths["docs/SSPROVE_SECURITY_REVIEW.pdf"]).toBe("487e5e3cb6c4854c3631df1136c457d728975fa3");
    expect(pin("libshrincs-hgrind").commit).toBe(LIB_HGRIND);
    expect(pin("libshrincs-hgrind").upstream_pr).toBe("SHRINCS/libshrincs PR 1");
    expect(pin("libshrincs-full").commit).toBe(LIB_FULL);
    expect(pin("libshrincs-full").bip_window).toBe("4fe68e3a68fd58be6b0e19436ff6fb7a3357a291");
  });

  it("resolves the verified RPC help/result checker paths on PIN-R4-net-node (issue 54672)", () => {
    const map = buildPinMap(pins.map((p) => p.data));
    const issues = checkNodePinCitations("graveyard/GRV-045241.md", "R4", [
      { pin: "PIN-R4-net-node", path: "src/rpc/util.cpp", blob: "5ebd5dcd0372bc3068fd47ce5bacea12c48806e3" },
      { pin: "PIN-R4-net-node", path: "src/rpc/util.h", blob: "949a2759101c7ad4691bdc708e1a248a128c9c50" },
    ], map);
    expect(issues).toEqual([]);
  });

  it("resolves the verified net-node verify-commits path without editing the pin manifest (issue 50331)", () => {
    const map = buildPinMap(pins.map((p) => p.data));
    expect(pin("net-node").paths["contrib/verify-commits/verify-commits.py"]).toBeUndefined();
    const issues = checkNodePinCitations("findings/FND-057133/finding.md", "R4", [
      { pin: "PIN-R4-net-node", path: "contrib/verify-commits/verify-commits.py", blob: "12c0101952e8af3d8808996fb6ef01bc4fbf597c" },
    ], map);
    expect(issues).toEqual([]);
    expect(checkNodePinCitations("findings/FND-057133/finding.md", "R4", [
      { pin: "PIN-R4-net-node", path: "contrib/verify-commits/verify-commits.py", blob: "de2d8e3762af3155a0559ca99213f4ae6ec93c40" },
    ], map)).toMatchObject([{ rule: "pin.blob-mismatch" }]);
  });

  it("resolves the verified libshrincs-full flake paths without editing the pin manifest (issue 37832)", () => {
    const map = buildPinMap(pins.map((p) => p.data));
    expect(pin("libshrincs-full").paths["flake.nix"]).toBeUndefined();
    expect(pin("libshrincs-full").paths["flake.lock"]).toBeUndefined();
    const issues = checkNodePinCitations("graveyard/GRV-029607.md", "R4", [
      { pin: "PIN-R4-libshrincs-full", path: "flake.nix", blob: "de2d8e3762af3155a0559ca99213f4ae6ec93c40" },
      { pin: "PIN-R4-libshrincs-full", path: "flake.lock", blob: "53db5909b812eeb4ad69141d8436322a35535032" },
    ], map);
    expect(issues).toEqual([]);
    expect(checkNodePinCitations("graveyard/GRV-029607.md", "R4", [
      { pin: "PIN-R4-libshrincs-full", path: "flake.lock", blob: "de2d8e3762af3155a0559ca99213f4ae6ec93c40" },
    ], map)).toMatchObject([{ rule: "pin.blob-mismatch" }]);
  });

  it("checks Flockroot citations against the pinned tree and rejects swapped blobs", () => {
    const map = buildPinMap(pins.map((p) => p.data));
    const check = (blob: string) => checkNodePinCitations("graveyard/GRV-045242.md", "R4", [
      { pin: "PIN-R4-impl-flockroot", path: "src/shrincs.rs", blob },
      { pin: "PIN-R4-impl-flockroot", path: "src/trace.rs", blob: "6631d3c8470292f8afeb9ffa1a84b03da745ee39" },
    ], map);
    expect(check("08661ffe45bae8db197291797ce9e998eda3f622")).toEqual([]);
    expect(check("6631d3c8470292f8afeb9ffa1a84b03da745ee39")).toMatchObject([{ rule: "pin.blob-mismatch" }]);
  });

  it("publishes a valid 12-commit spec-version map including 4fe68e3 for PIN-R4-libshrincs-full and aba7b30 for R3/R4 drafting head", () => {
    const sv = JSON.parse(readFileSync(join(root, "baseline/R4/spec-versions.json"), "utf8")) as {
      chain: { commit: string; used_by: string[]; commits_to_next: number | null; commits_behind_r1: number }[];
    };
    expect(sv.chain).toHaveLength(12);
    expect(sv.chain.some((c) => c.commit === "4fe68e3a68fd58be6b0e19436ff6fb7a3357a291" && c.used_by.includes("PIN-R4-libshrincs-full"))).toBe(true);
    sv.chain.forEach((c, i) => {
      expect(c.commits_behind_r1).toBe(sv.chain.slice(i, -1).reduce((n, x) => n + (x.commits_to_next ?? 0), 0));
    });
    const ids = new Set(pins.map((p) => p.data.id));
    for (const c of sv.chain) for (const id of c.used_by) expect(ids.has(id), id).toBe(true);
  });

  it("maps 37 COD-libshrincs-* graph nodes and 20 R4 cross-review tasks (TASK-032001..TASK-032020) with zero F4/F5 backlinks", () => {
    const codFiles = readdirSync(join(root, "graph", "code")).filter((f) => f.startsWith("COD-libshrincs-") && f.endsWith(".md"));
    expect(codFiles).toHaveLength(37);
    for (const f of codFiles) {
      const raw = readFileSync(join(root, "graph", "code", f), "utf8");
      expect(raw, f).not.toMatch(/(?<![\w/.-])[A-Za-z0-9][\w.-]*\/[\w.-]+#\d+(?!\w)/);
    }
    const taskFiles = readdirSync(join(root, "tasks")).filter((f) => /^TASK-0320(?:0[1-9]|1\d|20)\.md$/.test(f)).sort();
    expect(taskFiles).toHaveLength(20);
    for (const f of taskFiles) {
      const raw = readFileSync(join(root, "tasks", f), "utf8");
      const { data } = parseFrontMatter(raw, `tasks/${f}`);
      const t = data as unknown as TaskFrontMatter;
      expect(t.baseline, f).toBe("R4");
      expect(t.scope_author_maintainer, f).toBe(true);
      expect(raw, f).toMatch(/\n\*\*Question:\*\* [^\n]+\?\n/);
      expect(raw, f).not.toMatch(/(?<![\w/.-])[A-Za-z0-9][\w.-]*\/[\w.-]+#\d+(?!\w)/);
      expect(raw, f).not.toMatch(/\b(contact|reach out|notify|email|mailing list|comment on)\b/i);
    }
    for (const p of r4.values()) {
      const raw = readFileSync(join(root, p.path), "utf8");
      expect(raw, p.path).not.toMatch(/(?<![\w/.-])[A-Za-z0-9][\w.-]*\/[\w.-]+#\d+(?!\w)/);
    }
  });
});
