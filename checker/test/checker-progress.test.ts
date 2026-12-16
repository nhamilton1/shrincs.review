// Regression tests for issues 54040 / 53311 / 45837: bounded local validation-slot waits, unbuffered stderr
// progress for long runs, and clean stdout for JSON/machine output.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { progressDelayMs, startProgress } from "../src/cli-progress.ts";
import { bunVersionWarning, DEFAULT_VALIDATE_WAIT_MS, MIN_BUN_VERSION, slotSettings } from "../src/validation-slot.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(ROOT, "checker/src/cli.ts");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempRepo() {
  const root = mkdtempSync(join(tmpdir(), "checker-progress-"));
  dirs.push(root);
  cpSync(join(ROOT, "policy"), join(root, "policy"), { recursive: true });
  mkdirSync(join(root, "baseline"), { recursive: true });
  writeFileSync(join(root, "baseline", "CURRENT"), "R0\n");
  return root;
}

function localEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const k of ["CI", "SHRINCS_VALIDATE_CONCURRENCY", "SHRINCS_VALIDATE_WAIT", "SHRINCS_VALIDATE_LOCK_DIR", "SHRINCS_CHECKER_PROGRESS_SECONDS"]) {
    if (!(k in extra)) delete env[k];
  }
  return env;
}

describe("cli progress (unbuffered stderr, never stdout)", () => {
  it("parses the progress delay setting", () => {
    expect(progressDelayMs({})).toBe(2000);
    expect(progressDelayMs({ SHRINCS_CHECKER_PROGRESS_SECONDS: "0" })).toBe(0);
    expect(progressDelayMs({ SHRINCS_CHECKER_PROGRESS_SECONDS: "0.5" })).toBe(500);
    expect(progressDelayMs({ SHRINCS_CHECKER_PROGRESS_SECONDS: "off" })).toBeUndefined();
    expect(progressDelayMs({ SHRINCS_CHECKER_PROGRESS_SECONDS: "bogus" })).toBe(2000);
  });

  it("stays silent before the delay, then reports phases with throttling", () => {
    let t = 10_000;
    const lines: string[] = [];
    const p = startProgress("validate", {
      env: { SHRINCS_CHECKER_PROGRESS_SECONDS: "2" },
      now: () => t,
      write: (line) => lines.push(line),
    });
    p.phase("loading records");
    expect(lines).toEqual([]);
    p.announce("starting (pid 1, bun 1.4.0, root /x)");
    expect(lines).toEqual(["checker: validate: starting (pid 1, bun 1.4.0, root /x)"]);
    t += 2_000;
    p.phase("checking records");
    expect(lines).toEqual(["checker: validate: starting (pid 1, bun 1.4.0, root /x)", "checker: validate: checking records (2.0 s)"]);
    t += 100;
    p.phase("writing result");
    expect(lines).toHaveLength(2); // throttled
    p.phase("writing result", true);
    expect(lines[2]).toBe("checker: validate: writing result (2.1 s)"); // forced stage boundary
    t += 1_000;
    p.phase("finishing");
    expect(lines[3]).toBe("checker: validate: finishing (3.1 s)");
    p.stop();

    const immediate: string[] = [];
    const q = startProgress("presubmit", {
      env: { SHRINCS_CHECKER_PROGRESS_SECONDS: "0" },
      write: (line) => immediate.push(line),
    });
    q.phase("reading branch");
    q.stop();
    expect(immediate).toEqual(["checker: presubmit: reading branch (0.0 s)"]);
  });

  it("disables progress and the startup notice with off", () => {
    const lines: string[] = [];
    const p = startProgress("validate", {
      env: { SHRINCS_CHECKER_PROGRESS_SECONDS: "off" },
      now: () => 0,
      write: (line) => lines.push(line),
    });
    p.announce("starting");
    p.phase("loading");
    p.stop();
    expect(lines).toEqual([]);
  });

  it("warns only for unsupported Bun versions", () => {
    expect(bunVersionWarning("1.3.11")).toContain(`>= ${MIN_BUN_VERSION}`);
    expect(bunVersionWarning("1.3.11")).toContain("1.3.11");
    expect(bunVersionWarning(undefined)).toContain("no Bun runtime");
    expect(bunVersionWarning("1.4.0")).toBeUndefined();
    expect(bunVersionWarning("1.4.4")).toBeUndefined();
    expect(bunVersionWarning("2.0.0")).toBeUndefined();
  });

  it("validate --json keeps stdout machine-readable while progress goes to stderr", () => {
    const root = tempRepo();
    const r = spawnSync("bun", [CLI, "validate", root, "--json"], {
      encoding: "utf8",
      env: localEnv({
        SHRINCS_VALIDATE_CONCURRENCY: "off",
        SHRINCS_VALIDATE_CACHE: "off",
        SHRINCS_CHECKER_PROGRESS_SECONDS: "0",
      }),
    });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ errors: [], flags: [] });
    expect(r.stdout).not.toContain("checker: validate:");
    expect(r.stderr).toMatch(/^checker: validate: starting \(pid \d+, bun [^)]+, root .+\)$/m);
    expect(r.stderr).toContain("checker: validate: reading options and policy");
    expect(r.stderr).toContain("checker: validate: loading policy");
    expect(r.stderr).toContain("checker: validate: loading repository records");
    expect(r.stderr).toContain("checker: validate: discovered 0 record files");
    expect(r.stderr).toContain("checker: validate: checking 0 record(s)");
    expect(r.stderr).toContain("checker: validate: indexing repository graph");
    expect(r.stderr).toContain("checker: validate: checking knowledge web");
    expect(r.stderr).toContain("checker: validate: checking prior-work citations");
    expect(r.stderr).toContain("checker: validate: writing result");
  });

  it("lint-pr-body --json keeps stdout clean with progress on stderr", () => {
    const root = tempRepo();
    const body = join(root, "body.md");
    writeFileSync(body, "plain body\n");
    const r = spawnSync("bun", [CLI, "lint-pr-body", body, root, "--json"], {
      encoding: "utf8",
      env: localEnv({ SHRINCS_CHECKER_PROGRESS_SECONDS: "0" }),
    });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ errors: [] });
    expect(r.stderr).toContain("checker: lint-pr-body: starting (");
    expect(r.stderr).toContain("checker: lint-pr-body: reading policy and");
    expect(r.stderr).toContain("checker: lint-pr-body: writing result");
  });

  it("a held slot reports waiting/timeout guidance and exits 75 within the configured wait", async () => {
    const root = tempRepo();
    const lockDir = join(root, "locks");
    const holderEnv = localEnv({ SHRINCS_VALIDATE_CONCURRENCY: "1", SHRINCS_VALIDATE_LOCK_DIR: lockDir });
    const holder = spawn("bun", [join(ROOT, "checker/test/slot-holder.ts"), root], { env: holderEnv, stdio: ["ignore", "pipe", "pipe"] });
    try {
      await new Promise<void>((done, fail) => {
        holder.stdout!.on("data", (d: Buffer) => {
          if (d.toString().startsWith("held")) done();
        });
        holder.on("exit", (code) => fail(new Error(`slot holder exited with ${code}`)));
      });
      expect(JSON.parse(readFileSync(join(lockDir, "slot-0.lock"), "utf8"))).toMatchObject({ pid: holder.pid });
      const r = spawnSync("bun", [CLI, "validate", root], {
        encoding: "utf8",
        env: localEnv({
          SHRINCS_VALIDATE_CONCURRENCY: "1",
          SHRINCS_VALIDATE_LOCK_DIR: lockDir,
          SHRINCS_VALIDATE_WAIT: "0.3",
        }),
      });
      expect(r.status).toBe(75);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("checker: validate: starting (");
      expect(r.stderr).toContain("validation slot: waiting");
      expect(r.stderr).toContain("timeout in");
      expect(r.stderr).toContain("SHRINCS_VALIDATE_WAIT=<seconds>");
    } finally {
      holder.kill("SIGKILL");
      await new Promise<void>((done) => (holder.exitCode !== null || holder.signalCode !== null ? done() : holder.on("exit", () => done())));
    }
    expect(slotSettings(root, { SHRINCS_VALIDATE_LOCK_DIR: lockDir })?.waitMs).toBe(DEFAULT_VALIDATE_WAIT_MS);
  });

  it("presubmit reports stderr progress phases without touching JSON stdout", () => {
    const root = tempRepo();
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.name=A Person", "-c", "user.email=a@example.org", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    };
    git("init", "-q", "-b", "main");
    writeFileSync(join(root, "README.md"), "base\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "t/TASK-000001/7");
    mkdirSync(join(root, "graveyard"), { recursive: true });
    writeFileSync(join(root, "graveyard", "GRV-000001.md"), "---\nid: \"GRV-000001\"\ntype: \"graveyard\"\n---\nNothing.\n");
    git("add", "-A");
    git("commit", "-q", "-m", "TASK-000001 lead-research: nothing found\n\nAgent: test-tool/test-model\nTask: TASK-000001\nSigned-off-by: A Person <a@example.org>");
    const body = join(root, "body.md");
    writeFileSync(
      body,
      "## Record\n\n```\ntask: TASK-000001\nlease: 7\nfinding: none\nreview: none\nsubject: none\n```\n\n- [x] No writes outside the `shrincsnet` organisation: neither I nor my agent created anything outside it.\n",
    );
    const r = spawnSync(
      "bun",
      [CLI, "presubmit", root, "--title=TASK-000001 lead-research: nothing found", `--body=${body}`, "--base=main", "--kind=lead-research", "--json"],
      { encoding: "utf8", env: localEnv({ SHRINCS_CHECKER_PROGRESS_SECONDS: "0" }) },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ errors: [] });
    expect(r.stderr).toContain("checker: presubmit: starting (");
    expect(r.stderr).toContain("checker: presubmit: loading policy");
    expect(r.stderr).toContain("checker: presubmit: reading branch and merge base");
    expect(r.stderr).toContain("checker: presubmit: reading changed files");
    expect(r.stderr).toContain("checker: presubmit: checking pull request rules");
    expect(r.stderr).toContain("checker: presubmit: writing result");
  });
});
