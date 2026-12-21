// Small helpers shared by the packaging commands.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export const sha256Hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
export const sha256B64 = (b: Uint8Array): string => createHash("sha256").update(b).digest("base64");
export const sha512B64 = (b: Uint8Array): string => createHash("sha512").update(b).digest("base64");

export function run(cmd: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): string {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: env ?? process.env, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.status}):\n${r.stderr}${r.stdout}`);
  return r.stdout;
}

/** `<short sha>` of HEAD, with `-dirty` when tracked files differ from HEAD. */
export function gitVersion(repoRoot: string): string {
  const sha = run("git", ["rev-parse", "--short", "HEAD"], repoRoot).trim();
  const dirty = run("git", ["status", "--porcelain", "--untracked-files=no"], repoRoot).trim() !== "";
  return dirty ? `${sha}-dirty` : sha;
}

export const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Strip the checkout directory from Bun's synthesized CJS `__filename`/`__dirname` bindings for reproducible builds across worktrees. */
export function stripBuildRootFromBundle(source: string, cwd: string): string {
  const roots = new Set<string>();
  const resolved = resolve(cwd).replace(/\/+$/, "");
  if (resolved.length > 0) roots.add(resolved);
  try {
    const real = realpathSync(cwd).replace(/\/+$/, "");
    if (real.length > 0) roots.add(real);
  } catch {
    // Keep the resolved path when called with a non-existent synthetic directory.
  }
  const ordered = [...roots].sort((a, b) => b.length - a.length);
  const rewriteLiteral = (literal: string): string => {
    const value = JSON.parse(literal) as unknown;
    if (typeof value !== "string") return literal;
    for (const root of ordered) {
      if (value === root) return JSON.stringify(".");
      if (value.startsWith(`${root}/`)) return JSON.stringify(value.slice(root.length + 1));
    }
    return literal;
  };
  return source.replace(
    /^([ \t]*var )(__(?:filename|dirname)\d* = "(?:[^"\\]|\\.)*"(?:, __(?:filename|dirname)\d* = "(?:[^"\\]|\\.)*")*);$/gm,
    (_line, prefix: string, bindings: string) =>
      `${prefix}${bindings.replace(/\b(__(?:filename|dirname)\d* = )("(?:[^"\\]|\\.)*")/g, (_m, lhs: string, lit: string) => `${lhs}${rewriteLiteral(lit)}`)};`,
  );
}

/** Bundle one entrypoint with `bun build`; rewrites synthesized CJS `__filename`/`__dirname` paths to be relative to `cwd`. */
export function bunBuild(entry: string, outfile: string, cwd: string, opts: { target: "node" | "bun"; banner?: string; external?: string[] }): void {
  const args = ["build", entry, "--target", opts.target, "--format", "esm", "--outfile", outfile];
  if (opts.banner) args.push("--banner", opts.banner);
  for (const e of opts.external ?? []) args.push("--external", e);
  run(process.execPath.endsWith("bun") ? process.execPath : "bun", args, cwd);
  const raw = readFileSync(outfile, "utf8");
  const normalized = stripBuildRootFromBundle(raw, cwd);
  if (normalized !== raw) writeFileSync(outfile, normalized);
}
