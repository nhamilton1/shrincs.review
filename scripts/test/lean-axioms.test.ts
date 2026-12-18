import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(ROOT, "scripts", "runner", "check-lean-axioms.py");

type Violation = { file: string; line: number; kind: string; detail: string };
type Summary = {
  files_checked: number;
  passed: number;
  failed: number;
  violations: Violation[];
};

function runCheck(source: string): { status: number; summary: Summary } {
  const dir = mkdtempSync(join(tmpdir(), "lean-axioms-"));
  try {
    const file = join(dir, "Sample.lean");
    writeFileSync(file, source);
    const result = spawnSync("python3", ["-I", SCRIPT, file], { encoding: "utf8" });
    const status = result.status ?? -1;
    if (status !== 0 && status !== 1) {
      throw new Error(`check-lean-axioms.py exited ${status}: ${result.stderr ?? ""}`);
    }
    return { status, summary: JSON.parse(result.stdout ?? "") as Summary };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("check-lean-axioms.py", () => {
  it("treats escaped identifiers and character literals as atomic tokens", () => {
    const valid = runCheck([
      "/- sorry -/",
      "def «slash -- dash» := '/'",
      "def «block /- marker» := '-'",
      'def quote := \'"\'',
      'def text := "sorry -- not a comment"',
      "theorem ok : True := by trivial",
    ].join("\n"));
    expect(valid.status).toBe(0);
    expect(valid.summary.violations).toEqual([]);

    const flagged = runCheck([
      "def «x -- y» := sorry",
      "def «x /- y» := 1",
      "def q := '\"'",
      "axiom hidden : False",
    ].join("\n"));
    expect(flagged.status).toBe(1);
    expect(flagged.summary.violations.map(v => [v.kind, v.line])).toEqual([
      ["sorry", 1],
      ["custom-axiom", 4],
    ]);
  });

  it("flags axiom and opaque declarations after attributes and modifiers", () => {
    const result = runCheck([
      "@[simp] axiom attr_axiom : False",
      "@[simp, ext] private noncomputable axiom multi_attr : False",
      "@[simp]",
      "protected unsafe axiom split_attr : False",
      "opaque hidden : Nat := 0",
      "private opaque hidden2 : Nat := 0",
    ].join("\n"));
    expect(result.status).toBe(1);
    expect(result.summary.violations.map(v => [v.kind, v.line])).toEqual([
      ["custom-axiom", 1],
      ["custom-axiom", 2],
      ["custom-axiom", 4],
      ["custom-axiom", 5],
      ["custom-axiom", 6],
    ]);
  });

  it("flags implemented_by and extern in both attribute forms", () => {
    const result = runCheck([
      "attribute [implemented_by f] g",
      'attribute [local extern "x"] h',
      "local attribute [scoped implemented_by k] m",
      '@[extern "symbol"] def n := 0',
      "attribute [local instance] n",
    ].join("\n"));
    expect(result.status).toBe(1);
    expect(result.summary.violations.map(v => [v.kind, v.line])).toEqual([
      ["implemented_by", 1],
      ["extern", 2],
      ["implemented_by", 3],
      ["extern", 4],
    ]);
  });

  it("flags sorryAx, native_decide, sorry and admit as whole words", () => {
    const result = runCheck([
      "def sorryCount := 0",
      'def label := "sorry sorryAx native_decide"',
      "def ch := '-'",
      "/- sorry sorryAx native_decide -/",
      "def «sorryAx» := 0",
      "@[simp] theorem bad : True := by native_decide",
      "theorem uses : True := sorryAx",
      "theorem plain : True := by sorry",
      "theorem other : True := by admit",
    ].join("\n"));
    expect(result.status).toBe(1);
    expect(result.summary.violations.map(v => [v.kind, v.line])).toEqual([
      ["native_decide", 6],
      ["sorryAx", 7],
      ["sorry", 8],
      ["admit", 9],
    ]);
  });
});
