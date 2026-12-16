// Output scoping for `validate`: full validation still runs over the whole tree, but flags are printed only for the
// paths selected with `--changed` or `--path`, and flags outside that scope are summarised as a count.
import { spawnSync } from "node:child_process";
import type { Issue } from "./issues.ts";

/** A bad `--changed` / `--path` argument or a git failure while resolving changed paths (CLI exit code 2). */
export class ValidateScopeUsageError extends Error {}

/** Parsed output-scope flags; `changedBase` is undefined when `--changed` used its default base. */
export interface ValidateScopeFlags {
  changed: boolean;
  changedBase?: string;
  paths: string[];
}

/** Parse `--changed[=<base>]` and `--path=<path>` from validate's arguments, or return undefined when neither is used. */
export function parseValidateScopeFlags(args: readonly string[]): ValidateScopeFlags | undefined {
  let changed = false;
  let changedBase: string | undefined;
  const paths: string[] = [];
  for (const arg of args) {
    if (arg === "--changed") {
      changed = true;
    } else if (arg.startsWith("--changed=")) {
      const base = arg.slice("--changed=".length).trim();
      if (!base) throw new ValidateScopeUsageError("usage: --changed=<base> needs a git ref");
      changed = true;
      changedBase = base;
    } else if (arg === "--path") {
      throw new ValidateScopeUsageError("usage: --path=<path> needs a path relative to the repository root");
    } else if (arg.startsWith("--path=")) {
      paths.push(normalizeScopePath(arg.slice("--path=".length)));
    }
  }
  return changed || paths.length > 0 ? { changed, changedBase, paths } : undefined;
}

/** Normalize one `--path` argument to a repo-relative POSIX path (`.` means the whole repository). */
export function normalizeScopePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new ValidateScopeUsageError("usage: --path=<path> needs a path relative to the repository root");
  const path = trimmed.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (path === "." || path === "") return "";
  if (path.startsWith("/") || path.split("/").includes("..")) {
    throw new ValidateScopeUsageError(`--path must stay inside the repository: ${raw}`);
  }
  return path;
}

function runGit(root: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return {
    ok: result.status === 0 && !result.error,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? result.error?.message ?? "",
  };
}

function gitRefExists(root: string, ref: string): boolean {
  return runGit(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).ok;
}

/**
 * Paths changed in a git checkout: committed, staged and unstaged changes since the merge base with `base` (default
 * origin/main, then main, then HEAD), plus untracked files. Deleted paths are included; issues never point at them.
 */
export function changedRepoPaths(root: string, base?: string): string[] {
  let selectedBase: string;
  if (base !== undefined) {
    if (!gitRefExists(root, base)) throw new ValidateScopeUsageError(`--changed cannot find git ref ${base}`);
    selectedBase = base;
  } else if (gitRefExists(root, "origin/main")) {
    selectedBase = "origin/main";
  } else if (gitRefExists(root, "main")) {
    selectedBase = "main";
  } else if (gitRefExists(root, "HEAD")) {
    selectedBase = "HEAD";
  } else {
    throw new ValidateScopeUsageError("--changed needs a git checkout with at least one commit");
  }
  const mergeBase = runGit(root, ["merge-base", selectedBase, "HEAD"]);
  if (!mergeBase.ok) {
    throw new ValidateScopeUsageError(`--changed cannot compare HEAD with ${selectedBase}: ${mergeBase.stderr.trim() || "git merge-base failed"}`);
  }
  const changed = runGit(root, ["diff", "--name-only", "-z", "--relative", mergeBase.stdout.trim(), "--"]);
  if (!changed.ok) {
    throw new ValidateScopeUsageError(`--changed could not list git changes: ${changed.stderr.trim() || "git diff failed"}`);
  }
  const untracked = runGit(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!untracked.ok) {
    throw new ValidateScopeUsageError(`--changed could not list untracked files: ${untracked.stderr.trim() || "git ls-files failed"}`);
  }
  const paths = new Set<string>();
  for (const output of [changed.stdout, untracked.stdout]) {
    for (const path of output.split("\0")) if (path) paths.add(path);
  }
  return [...paths].sort();
}

/** Resolve `--changed` and `--path` into the set of exact file paths and directory prefixes that scope flag output. */
export function resolveValidateScopePaths(root: string, scope: ValidateScopeFlags): ReadonlySet<string> {
  const paths = new Set<string>(scope.paths);
  if (scope.changed) for (const path of changedRepoPaths(root, scope.changedBase)) paths.add(path);
  return paths;
}

/** Whether a record path is selected by the scope set: exact file match, a directory prefix, or `""` for all paths. */
export function pathInValidateScope(path: string, scopePaths: ReadonlySet<string>): boolean {
  if (scopePaths.has("") || scopePaths.has(path)) return true;
  for (const selected of scopePaths) if (path.startsWith(`${selected}/`)) return true;
  return false;
}

/** Split flags into selected flags to print and a count of flags hidden outside the output scope. */
export function scopeValidationFlags(
  flags: readonly Issue[],
  scopePaths: ReadonlySet<string>,
): { visible: Issue[]; outsideScope: number } {
  const visible: Issue[] = [];
  let outsideScope = 0;
  for (const issue of flags) {
    if (pathInValidateScope(issue.path, scopePaths)) visible.push(issue);
    else outsideScope++;
  }
  return { visible, outsideScope };
}
