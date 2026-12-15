// Batch worktrees and dependencies (ADR 5098). A batch tree is extracted with `git archive` (no `.git`: the checker
// can never reach the mirror) and gets `node_modules` links into a cache keyed by main's lockfile and workspace
// manifests, installed once per change with `bun install --frozen-lockfile --ignore-scripts`, as ci.yml installs.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TrainGit } from "./git.ts";

export class WorkspaceError extends Schema.TaggedError<WorkspaceError>()(
  "TrainWorkspace.Error",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

const RootManifest = Schema.Struct({
  workspaces: Schema.optionalKey(Schema.Array(Schema.String)),
});
const decodeRootManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(RootManifest));

const runCommand = Effect.fn("TrainWorkspace.runCommand")(function* (
  argv: readonly string[],
  cwd: string,
  env: Record<string, string | undefined>,
  input?: Buffer,
) {
  return yield* Effect.callback<void, WorkspaceError>((resume) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env: env as Record<string, string>,
      stdio: [input ? "pipe" : "ignore", "ignore", "pipe"],
    });
    let err = "";
    child.stderr!.on("data", (b: Buffer) => {
      err = (err + b.toString()).slice(-4000);
    });
    child.on("error", (cause) => {
      resume(Effect.fail(new WorkspaceError({ operation: argv[0] ?? "spawn", detail: String(cause), cause })));
    });
    child.on("close", (code) => {
      if (code === 0) resume(Effect.void);
      else resume(Effect.fail(new WorkspaceError({ operation: argv[0] ?? "spawn", detail: `${argv[0]} exited ${code}: ${err.trim().slice(-500)}` })));
    });
    if (input) child.stdin!.end(input);
    return Effect.sync(() => {
      child.kill("SIGKILL");
    });
  });
});

/** The manifests `bun install` reads: root package.json and bun.lock, plus each workspace's package.json. */
export const manifestPaths = Effect.fn("TrainWorkspace.manifestPaths")(function* (tip: string) {
  const git = yield* TrainGit.Service;
  const shown = yield* git.run(["show", `${tip}:package.json`]);
  const root = yield* decodeRootManifest(shown.stdout).pipe(
    Effect.mapError((cause) => new WorkspaceError({ operation: "manifestPaths", detail: "invalid root package.json", cause })),
  );
  const ws = (root.workspaces ?? []).filter((w) => /^[A-Za-z0-9._/-]+$/.test(w) && !w.includes(".."));
  return ["package.json", "bun.lock", ...ws.map((w) => `${w}/package.json`)];
});

export const depsKey = Effect.fn("TrainWorkspace.depsKey")(function* (tip: string) {
  const git = yield* TrainGit.Service;
  const paths = yield* manifestPaths(tip);
  const h = createHash("sha256");
  const files = new Map<string, string>();
  for (const p of paths) {
    const text = (yield* git.run(["show", `${tip}:${p}`])).stdout;
    files.set(p, text);
    h.update(`${p}\0${text.length}\0${text}\0`);
  }
  return { key: h.digest("hex").slice(0, 32), files };
});

/** `<depsRoot>/<key>` with node_modules installed (once per key). Network: the npm registry through the proxy. */
export const ensureDeps = Effect.fn("TrainWorkspace.ensureDeps")(function* (
  tip: string,
  depsRoot: string,
  env: Record<string, string | undefined>,
) {
  const { key, files } = yield* depsKey(tip);
  const dir = join(depsRoot, key);
  if (existsSync(join(dir, ".complete"))) return { dir, key, installed: false };
  const tmp = `${dir}.tmp-${process.pid}`;
  yield* Effect.try({
    try: () => {
      rmSync(tmp, { recursive: true, force: true });
      for (const [p, text] of files) {
        mkdirSync(dirname(join(tmp, p)), { recursive: true });
        writeFileSync(join(tmp, p), text);
      }
    },
    catch: (cause) => new WorkspaceError({ operation: "ensureDeps.stage", detail: "failed to stage manifests", cause }),
  });
  yield* runCommand(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], tmp, env);
  const nowMs = yield* Clock.currentTimeMillis;
  yield* Effect.try({
    try: () => {
      writeFileSync(join(tmp, ".complete"), new Date(nowMs).toISOString());
      rmSync(dir, { recursive: true, force: true });
      renameSync(tmp, dir);
    },
    catch: (cause) => new WorkspaceError({ operation: "ensureDeps.commit", detail: "failed to commit deps cache", cause }),
  });
  return { dir, key, installed: true };
});

/** Extract `tip` into `dir` and link every node_modules the deps install produced. */
export const materialize = Effect.fn("TrainWorkspace.materialize")(function* (
  mirrorDir: string,
  tip: string,
  dir: string,
  deps: { readonly dir: string },
  manifests: readonly string[],
  env: Record<string, string | undefined>,
) {
  yield* Effect.try({
    try: () => {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
    },
    catch: (cause) => new WorkspaceError({ operation: "materialize.mkdir", detail: "failed to prepare work dir", cause }),
  });

  const archive = yield* Effect.callback<Buffer, WorkspaceError>((resume) => {
    const chunks: Buffer[] = [];
    const child = spawn("git", ["-C", mirrorDir, "archive", "--format=tar", tip], {
      env: env as Record<string, string>,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (b: Buffer) => chunks.push(b));
    child.on("error", (cause) => {
      resume(Effect.fail(new WorkspaceError({ operation: "git-archive", detail: String(cause), cause })));
    });
    child.on("close", (code) => {
      if (code === 0) resume(Effect.succeed(Buffer.concat(chunks)));
      else resume(Effect.fail(new WorkspaceError({ operation: "git-archive", detail: `git archive exited ${code}` })));
    });
    return Effect.sync(() => {
      child.kill("SIGKILL");
    });
  });

  yield* runCommand(["tar", "-x", "-f", "-", "--no-same-owner", "--no-same-permissions"], dir, env, archive);

  yield* Effect.try({
    try: () => {
      for (const m of manifests.filter((p) => p.endsWith("package.json"))) {
        const sub = dirname(m) === "." ? "" : dirname(m);
        const target = join(deps.dir, sub, "node_modules");
        if (!existsSync(target)) continue;
        if (sub === "") {
          // A real root node_modules of links: tools that write caches there (Vitest's .vite) write into the batch tree,
          // never into the shared, read-only install.
          mkdirSync(join(dir, "node_modules"));
          for (const entry of readdirSync(target)) symlinkSync(join(target, entry), join(dir, "node_modules", entry));
        } else {
          symlinkSync(target, join(dir, sub, "node_modules"));
        }
      }
    },
    catch: (cause) => new WorkspaceError({ operation: "materialize.link", detail: "failed to link node_modules", cause }),
  });
});

export * as TrainWorkspace from "./workspace.ts";
