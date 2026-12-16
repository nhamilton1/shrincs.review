// The machine-wide limit on concurrent full loads (validation-slot.ts): shared by every worktree of a clone, freed
// when a holder dies, configurable, off in CI, and taken before cli.ts loads anything expensive.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_VALIDATE_WAIT_MS, gitCommonDir, SLOT_TIMEOUT_EXIT, slotSettings, ValidationSlotError } from "../src/validation-slot.ts";
import { ROOT } from "./fixtures.ts";

const CLI = join(ROOT, "checker/src/cli.ts");
const HOLDER = join(ROOT, "checker/test/slot-holder.ts");
const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A clone with one linked worktree, laid out as git lays them out (`.git` directory; `.git` file naming
 * `.git/worktrees/<name>`, whose `commondir` points back), each holding a tiny valid checkout.
 */
function cloneWithWorktree() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "slot-")));
  dirs.push(base);
  const main = join(base, "main");
  const wt = join(base, "wt");
  const wtGit = join(main, ".git", "worktrees", "wt");
  mkdirSync(wtGit, { recursive: true });
  writeFileSync(join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(wtGit, "commondir"), "../..\n");
  for (const root of [main, wt]) {
    cpSync(join(ROOT, "policy"), join(root, "policy"), { recursive: true });
    mkdirSync(join(root, "baseline"), { recursive: true });
    writeFileSync(join(root, "baseline", "CURRENT"), "R0\n");
  }
  writeFileSync(join(wt, ".git"), `gitdir: ${wtGit}\n`);
  return { main, wt, common: join(main, ".git"), lockDir: join(main, ".git", "shrincs-validate") };
}

/** The environment of a developer machine: CI unset, default limit. */
function localEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const k of ["CI", "SHRINCS_VALIDATE_CONCURRENCY", "SHRINCS_VALIDATE_WAIT", "SHRINCS_VALIDATE_LOCK_DIR"]) if (!(k in extra)) delete env[k];
  return env;
}

/** Start a slot holder and resolve once it holds its slot. */
function hold(root: string, env = localEnv()): Promise<ChildProcess> {
  const child = spawn("bun", [HOLDER, root], { env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  return new Promise((done, fail) => {
    child.stdout!.on("data", (d: Buffer) => {
      if (d.toString().startsWith("held")) done(child);
    });
    child.on("exit", (code) => fail(new Error(`holder exited with ${code}`)));
  });
}

const exited = (c: ChildProcess) => new Promise<number | null>((done) => (c.exitCode !== null || c.signalCode !== null ? done(c.exitCode) : c.on("exit", (code) => done(code))));

function validate(root: string, env: NodeJS.ProcessEnv, cmd = "validate") {
  return spawnSync("bun", [CLI, cmd, root], { encoding: "utf8", env });
}

describe("settings", () => {
  it("finds the common git directory from a clone and from a linked worktree", () => {
    const { main, wt, common } = cloneWithWorktree();
    expect(gitCommonDir(main)).toBe(common);
    expect(gitCommonDir(wt)).toBe(common);
    expect(gitCommonDir(join(wt, "baseline"))).toBe(common);
    // and agrees with git itself on the checkout running the tests (rev-parse reads; it starts no daemon)
    const git = spawnSync("git", ["-C", ROOT, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" });
    if (git.status === 0) expect(realpathSync(gitCommonDir(ROOT)!)).toBe(realpathSync(git.stdout.trim()));
  });
  it("defaults to one slot locally, none in CI unless asked, and validates its values", () => {
    const { wt, lockDir } = cloneWithWorktree();
    expect(slotSettings(wt, {})).toEqual({ slots: 1, waitMs: DEFAULT_VALIDATE_WAIT_MS, dir: lockDir });
    expect(slotSettings(wt, { CI: "true" })).toBeUndefined();
    expect(slotSettings(wt, { CI: "false" })?.slots).toBe(1);
    expect(slotSettings(wt, { CI: "true", SHRINCS_VALIDATE_CONCURRENCY: "2", SHRINCS_VALIDATE_WAIT: "1.5" })).toEqual({ slots: 2, waitMs: 1500, dir: lockDir });
    expect(slotSettings(wt, { SHRINCS_VALIDATE_CONCURRENCY: "off" })).toBeUndefined();
    expect(slotSettings(wt, { SHRINCS_VALIDATE_CONCURRENCY: "0" })).toBeUndefined();
    expect(slotSettings(wt, { SHRINCS_VALIDATE_LOCK_DIR: "/x/y" })?.dir).toBe("/x/y");
    for (const bad of ["-1", "65", "two", "1.5"]) expect(() => slotSettings(wt, { SHRINCS_VALIDATE_CONCURRENCY: bad })).toThrow(ValidationSlotError);
    expect(() => slotSettings(wt, { SHRINCS_VALIDATE_WAIT: "soon" })).toThrow(ValidationSlotError);
    // Outside a git checkout there is nothing shared to coordinate through, unless a directory is given.
    const loose = mkdtempSync(join(tmpdir(), "slot-loose-"));
    dirs.push(loose);
    expect(gitCommonDir(loose)).toBeUndefined();
    expect(slotSettings(loose, {})).toBeUndefined();
  });
  it("a bad setting is a usage error (exit 2) before anything loads", () => {
    const { wt } = cloneWithWorktree();
    const r = validate(wt, localEnv({ SHRINCS_VALIDATE_CONCURRENCY: "many" }));
    expect(r).toMatchObject({ status: 2, stdout: "" });
    expect(r.stderr).toContain("SHRINCS_VALIDATE_CONCURRENCY");
  });
});

describe("one full load at a time across worktrees", () => {
  it("a run in another worktree waits for the holder and gives up after SHRINCS_VALIDATE_WAIT with exit 75", async () => {
    const { main, wt, lockDir } = cloneWithWorktree();
    const holder = await hold(main);
    expect(JSON.parse(readFileSync(join(lockDir, "slot-0.lock"), "utf8"))).toMatchObject({ pid: holder.pid, root: main });
    // atlas and rank-graveyard load the whole repository too
    for (const cmd of ["validate", "derive", "atlas", "rank-graveyard"]) {
      const r = validate(wt, localEnv({ SHRINCS_VALIDATE_WAIT: "0.5" }), cmd);
      expect(r.status).toBe(SLOT_TIMEOUT_EXIT);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain(`held by pid ${holder.pid}`);
    }
    // lint-pr-body loads no records and needs no slot
    const body = join(wt, "body.md");
    writeFileSync(body, "plain\n");
    expect(spawnSync("bun", [CLI, "lint-pr-body", body, wt], { encoding: "utf8", env: localEnv() }).status).toBe(0);
  });
  it("a killed holder frees its slot at once (no stale lock), and a waiting run then proceeds", async () => {
    const { main, wt } = cloneWithWorktree();
    const holder = await hold(main);
    const waiting = spawn("bun", [CLI, "validate", wt], { env: localEnv(), stdio: ["ignore", "pipe", "pipe"] });
    children.push(waiting);
    let stderr = "";
    waiting.stderr!.on("data", (d: Buffer) => (stderr += d.toString()));
    await new Promise((r) => setTimeout(r, 1000));
    expect(waiting.exitCode).toBeNull();
    expect(stderr).toContain("validation slot: waiting");
    holder.kill("SIGKILL"); // a crash: no cleanup code runs
    expect(await exited(waiting)).toBe(0);
    expect(stderr).toContain("validation slot: got slot 0");
    // and later runs are not blocked by anything the dead holder left behind
    expect(validate(wt, localEnv({ SHRINCS_VALIDATE_WAIT: "0" })).status).toBe(0);
  });
  it("a cancelled waiter holds nothing", async () => {
    const { main, wt } = cloneWithWorktree();
    const holder = await hold(main);
    const waiting = spawn("bun", [CLI, "validate", wt], { env: localEnv(), stdio: "ignore" });
    children.push(waiting);
    await new Promise((r) => setTimeout(r, 500));
    waiting.kill("SIGINT");
    await exited(waiting);
    holder.kill("SIGTERM");
    await exited(holder);
    expect(validate(main, localEnv({ SHRINCS_VALIDATE_WAIT: "0" })).status).toBe(0);
  });
  it("SHRINCS_VALIDATE_CONCURRENCY sets the number of slots; off and CI run without waiting", async () => {
    const { main, wt } = cloneWithWorktree();
    const two = localEnv({ SHRINCS_VALIDATE_CONCURRENCY: "2" });
    await hold(main, two);
    await hold(wt, two);
    expect(validate(wt, localEnv({ SHRINCS_VALIDATE_CONCURRENCY: "2", SHRINCS_VALIDATE_WAIT: "0.3" })).status).toBe(SLOT_TIMEOUT_EXIT);
    expect(validate(wt, localEnv({ SHRINCS_VALIDATE_CONCURRENCY: "3", SHRINCS_VALIDATE_WAIT: "0.3" })).status).toBe(0);
    expect(validate(wt, localEnv({ SHRINCS_VALIDATE_CONCURRENCY: "off" })).status).toBe(0);
    expect(validate(wt, localEnv({ CI: "true" })).status).toBe(0);
  });
  it("tolerates a garbled slot file", async () => {
    const { main, wt, lockDir } = cloneWithWorktree();
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "slot-0.lock"), "\u0000{not json\u001b[2J");
    expect(validate(wt, localEnv({ SHRINCS_VALIDATE_WAIT: "0" })).status).toBe(0);
    const holder = await hold(main);
    writeFileSync(join(lockDir, "slot-0.lock"), "\u001b[2J{garbage");
    const r = validate(wt, localEnv({ SHRINCS_VALIDATE_WAIT: "0.3" }));
    expect(r.status).toBe(SLOT_TIMEOUT_EXIT);
    expect(r.stderr).toContain("held by unknown");
    expect(r.stderr).not.toContain("\u001b");
    holder.kill("SIGKILL");
  });
});

  it("rejects untrusted .git files pointing outside a real git directory", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "slot-untrusted-")));
    dirs.push(base);
    const victim = join(base, "not-a-git-dir");
    mkdirSync(victim, { recursive: true });
    const fakeRepo = join(base, "fake");
    mkdirSync(fakeRepo, { recursive: true });
    writeFileSync(join(fakeRepo, ".git"), `gitdir: ${victim}\n`);
    expect(gitCommonDir(fakeRepo)).toBeUndefined();
    expect(slotSettings(fakeRepo, {})).toBeUndefined();
    // Non-existent target also rejected.
    writeFileSync(join(fakeRepo, ".git"), `gitdir: ${join(base, "missing")}\n`);
    expect(gitCommonDir(fakeRepo)).toBeUndefined();
  });
  it("a clean CLI exit truncates the slot file, and unwritable lock dirs fall back cleanly", () => {
    const { wt, lockDir } = cloneWithWorktree();
    const ok = validate(wt, localEnv());
    expect(ok.status).toBe(0);
    expect(readFileSync(join(lockDir, "slot-0.lock"), "utf8")).toBe("");
    // Point SHRINCS_VALIDATE_LOCK_DIR at a regular file so mkdirSync fails; validation still runs.
    const blocker = join(wt, "not-a-dir");
    writeFileSync(blocker, "x");
    const fallback = validate(wt, localEnv({ SHRINCS_VALIDATE_LOCK_DIR: blocker }));
    expect(fallback.status).toBe(0);
    expect(fallback.stderr).toContain("running without the concurrency limit");
  });
  it("cli.ts takes the slot before loading the Effect runtime, the schemas or any record", () => {
  const imports = (file: string) => [...readFileSync(join(ROOT, "checker/src", file), "utf8").matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  expect(imports("cli.ts")).toEqual(["node:path", "./validation-slot.ts"]);
  expect(imports("validation-slot.ts").every((m) => m!.startsWith("node:"))).toBe(true);
});
