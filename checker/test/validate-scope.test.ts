import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import {
  changedRepoPaths,
  normalizeScopePath,
  parseValidateScopeFlags,
  pathInValidateScope,
  scopeValidationFlags,
  ValidateScopeUsageError,
} from "../src/validate-scope.ts";
import { ROOT, conRec } from "./fixtures.ts";

const CLI = join(ROOT, "checker/src/cli.ts");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeRecord(root: string, path: string, data: unknown, body = "Body.\n") {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), `---\n${stringify(data)}---\n${body}`);
}

function git(root: string, ...args: string[]) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
}

/** A tiny git repository with one committed flagged concept record and `main` pointing at that commit. */
function tempGitRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "shrincs-scope-"));
  dirs.push(root);
  cpSync(join(ROOT, "policy"), join(root, "policy"), { recursive: true });
  mkdirSync(join(root, "baseline"), { recursive: true });
  writeFileSync(join(root, "baseline", "CURRENT"), "R0\n");
  writeRecord(root, "graph/concepts/CON-old.md", conRec("old").data, "<!-- hidden old -->\n");
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  git(root, "add", "-A");
  git(root, "commit", "-m", "base");
  return root;
}

function validate(root: string, ...args: string[]) {
  return spawnSync("bun", [CLI, "validate", root, ...args], { encoding: "utf8" });
}

describe("validate output scope helpers", () => {
  it("parses --changed, --changed=<base> and --path, and rejects malformed paths", () => {
    expect(parseValidateScopeFlags(["--validate", "--json"])).toBeUndefined();
    expect(parseValidateScopeFlags(["--changed"])).toEqual({ changed: true, changedBase: undefined, paths: [] });
    expect(parseValidateScopeFlags(["--changed=main", "--path=graveyard/GRV-000001.md"])).toEqual({
      changed: true,
      changedBase: "main",
      paths: ["graveyard/GRV-000001.md"],
    });
    expect(normalizeScopePath("./graveyard/")).toBe("graveyard");
    expect(normalizeScopePath(".")).toBe("");
    for (const bad of ["--changed=", "--path", "--path=", "--path=/etc/passwd", "--path=../outside"]) {
      expect(() => parseValidateScopeFlags([bad])).toThrow(ValidateScopeUsageError);
    }
  });
  it("matches exact files and directory prefixes without matching sibling names", () => {
    const scope = new Set(["graveyard/GRV-000001.md", "graph/concepts"]);
    expect(pathInValidateScope("graveyard/GRV-000001.md", scope)).toBe(true);
    expect(pathInValidateScope("graveyard/GRV-000002.md", scope)).toBe(false);
    expect(pathInValidateScope("graph/concepts/CON-a.md", scope)).toBe(true);
    expect(pathInValidateScope("graph/conceptions/CON-a.md", scope)).toBe(false);
    expect(pathInValidateScope("anything.md", new Set([""]))).toBe(true);
  });
  it("splits flags into visible flags and an outside-scope count", () => {
    const flags = [
      { path: "a.md", rule: "x", message: "old", level: "flag" as const },
      { path: "b.md", rule: "y", message: "new", level: "flag" as const },
    ];
    const result = scopeValidationFlags(flags, new Set(["b.md"]));
    expect(result.visible.map((f) => f.path)).toEqual(["b.md"]);
    expect(result.outsideScope).toBe(1);
  });
});

describe("validate scoped output (--changed / --path)", () => {
  it("default output still prints every flag; --changed prints only changed paths and counts untouched flags", () => {
    const root = tempGitRepo();
    writeRecord(root, "graph/concepts/CON-new.md", conRec("new").data, "<!-- hidden new -->\n");

    const full = validate(root);
    expect(full.status).toBe(0);
    expect(full.stderr).toContain("flag  graph/concepts/CON-old.md: [content.html-comment]");
    expect(full.stderr).toContain("flag  graph/concepts/CON-new.md: [content.html-comment]");
    expect(full.stdout).toMatch(/ok: 0 error\(s\), 2 flag\(s\);/);

    const scoped = validate(root, "--changed");
    expect(scoped.status).toBe(0);
    expect(scoped.stderr).toContain("flag  graph/concepts/CON-new.md: [content.html-comment]");
    expect(scoped.stderr).not.toContain("CON-old.md");
    expect(scoped.stdout).toContain("1 of 2 flag(s) shown (1 outside scope)");
  });

  it("--path scopes to a file or directory and --json reports flags_outside_scope", () => {
    const root = tempGitRepo();
    writeRecord(root, "graph/concepts/CON-new.md", conRec("new").data, "<!-- hidden new -->\n");

    const one = validate(root, "--path=graph/concepts/CON-old.md");
    expect(one.status).toBe(0);
    expect(one.stderr).toContain("CON-old.md");
    expect(one.stderr).not.toContain("CON-new.md");
    expect(one.stdout).toContain("1 of 2 flag(s) shown (1 outside scope)");

    const dir = validate(root, "--path=graph/concepts");
    expect(dir.status).toBe(0);
    expect(dir.stderr).toContain("CON-old.md");
    expect(dir.stderr).toContain("CON-new.md");
    expect(dir.stdout).toContain("2 of 2 flag(s) shown (0 outside scope)");

    const json = validate(root, "--changed", "--json");
    expect(json.status).toBe(0);
    expect(json.stderr).toContain("checker: validate: starting (");
    expect(json.stderr).not.toContain("flag ");
    const payload = JSON.parse(json.stdout) as { errors: unknown[]; flags: { path: string }[]; flags_outside_scope: number };
    expect(payload.errors).toEqual([]);
    expect(payload.flags.map((f) => f.path)).toEqual(["graph/concepts/CON-new.md"]);
    expect(payload.flags_outside_scope).toBe(1);

    const fullPayload = JSON.parse(validate(root, "--json").stdout) as Record<string, unknown>;
    expect(Object.keys(fullPayload).sort()).toEqual(["errors", "flags"]);
  });

  it("keeps full validation: errors outside the output scope still print and fail", () => {
    const root = tempGitRepo();
    writeRecord(root, "graph/concepts/CON-new.md", conRec("new").data, "<!-- hidden new -->\n");
    writeRecord(root, "graph/concepts/CON-bad.md", { ...conRec("bad").data, status: "accepted" });

    const scoped = validate(root, "--path=graph/concepts/CON-new.md");
    expect(scoped.status).toBe(1);
    expect(scoped.stderr).toContain("error graph/concepts/CON-bad.md: [schema.derived-field]");
    expect(scoped.stderr).toContain("flag  graph/concepts/CON-new.md: [content.html-comment]");
    expect(scoped.stderr).not.toContain("flag  graph/concepts/CON-old.md");
    expect(scoped.stdout).toContain("FAIL: 1 error(s)");
    expect(scoped.stdout).toContain("outside scope");
  });

  it("includes committed branch changes relative to an explicit base and untracked files", () => {
    const root = tempGitRepo();
    writeRecord(root, "graph/concepts/CON-committed.md", conRec("committed").data, "<!-- hidden committed -->\n");
    git(root, "add", "graph/concepts/CON-committed.md");
    git(root, "commit", "-m", "add committed record");
    writeRecord(root, "graph/concepts/CON-untracked.md", conRec("untracked").data, "<!-- hidden untracked -->\n");

    expect(changedRepoPaths(root, "HEAD~1").sort()).toEqual([
      "graph/concepts/CON-committed.md",
      "graph/concepts/CON-untracked.md",
    ]);
    const scoped = validate(root, "--changed=HEAD~1");
    expect(scoped.status).toBe(0);
    expect(scoped.stderr).toContain("CON-committed.md");
    expect(scoped.stderr).toContain("CON-untracked.md");
    expect(scoped.stderr).not.toContain("CON-old.md");
    expect(scoped.stdout).toContain("2 of 3 flag(s) shown (1 outside scope)");
  });

  it("rejects --changed outside git or with an unknown base as a usage error", () => {
    const root = mkdtempSync(join(tmpdir(), "shrincs-nogit-"));
    dirs.push(root);
    cpSync(join(ROOT, "policy"), join(root, "policy"), { recursive: true });
    mkdirSync(join(root, "baseline"), { recursive: true });
    writeFileSync(join(root, "baseline", "CURRENT"), "R0\n");

    const outside = validate(root, "--changed");
    expect(outside).toMatchObject({ status: 2, stdout: "" });
    expect(outside.stderr).toContain("--changed");

    const gitRoot = tempGitRepo();
    const missing = validate(gitRoot, "--changed=no-such-ref");
    expect(missing).toMatchObject({ status: 2, stdout: "" });
    expect(missing.stderr).toContain("no-such-ref");

    const badPath = validate(gitRoot, "--path=", "--json");
    expect(badPath).toMatchObject({ status: 2, stdout: "" });
    expect(badPath.stderr).toContain("--path");
  });
});
