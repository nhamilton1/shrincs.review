// Run from rust-api/ (or anywhere for `sample`). Cargo, not a checked-in list of filenames, discovers the integration tests.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const RULES_TARGETS = ["rules", "import_prepared", "kat_pin"] as const;
const REQUIRED_TARGETS = ["snapshot", "replay", "server", "content_sync_lock", ...RULES_TARGETS] as const;

/** Partition all Cargo integration test targets into two shards: `rules` (live/sampled rules parity) and `core` (everything else). */
export function rustTestShards(names: string[]): Map<string, string[]> {
  for (const name of REQUIRED_TARGETS) {
    if (!names.includes(name)) throw new Error(`Rust CI: missing Cargo test target ${name}`);
  }
  const rulesSet = new Set<string>(RULES_TARGETS);
  const core = names.filter(name => !rulesSet.has(name)).toSorted();
  return new Map<string, string[]>([
    ["rules", [...RULES_TARGETS]],
    ["core", core],
  ]);
}

// Match tests/rules/main.rs::sample (200 sorted entries), plus kat_pin's task.
// import_prepared also needs the first 40 Markdown files in graveyard.
function checkoutRuleSample() {
  const git = (args: string[]) => execFileSync("git", ["-C", REPO_ROOT, ...args], { encoding: "utf8", maxBuffer: 16 << 20 });
  const patterns = ["/*"];
  for (const dir of ["tasks", "graveyard", "reviews", "findings", "findings/coverage"]) {
    const entries = git(["ls-tree", "-z", "--name-only", `HEAD:${dir}`]).split("\0").filter(Boolean);
    if (entries.some(name => !/^[\w.-]+$/.test(name))) {
      // Never interpret a contributor's path as a sparse-checkout pattern.
      git(["sparse-checkout", "disable"]);
      return;
    }
    const names = entries.filter(name => dir !== "findings" || name.startsWith("FND-")).sort();
    const sample = new Set(names.slice(0, 200));
    if (dir === "graveyard") for (const name of names.filter(n => n.endsWith(".md")).slice(0, 40)) sample.add(name);
    if (dir === "tasks") sample.add("TASK-033832.md");
    patterns.push(`/${dir}/`, `!/${dir}/*`, ...[...sample].map(name => `/${dir}/${name}`));
  }
  execFileSync("git", ["-C", REPO_ROOT, "sparse-checkout", "set", "--no-cone", "--stdin"], { input: patterns.join("\n") + "\n" });
}

function generateRules(part: "content" | "cases", dir: string, root: string) {
  const count = (part === "cases" ? 1500 : 0) * Number(process.env.RULES_SCALE ?? 1);
  const seed = process.env.RULES_SEED ?? "1";
  if (!/^\d+$/.test(seed)) throw new Error("Rust CI: expected a numeric RULES_SEED");
  const out = join(dir, `${part}-${count}-${seed}.jsonl`);
  return once(spawn(process.execPath, [`tests/rules/${part}.ts`, out, String(count), seed, root], { stdio: "inherit" }), "close");
}

async function generateLiveRuleInputs(dir: string, root: string): Promise<number> {
  const [[contentCode], [casesCode]] = await Promise.all([
    generateRules("content", dir, root),
    generateRules("cases", dir, root),
  ]);
  if ((contentCode ?? 1) !== 0) return Number(contentCode ?? 1);
  return Number(casesCode ?? 1);
}

if (import.meta.main) {
  const shard = process.argv[2]!;
  if (shard === "sample") {
    checkoutRuleSample();
    process.exit(0);
  }
  if (process.argv[3] === "generate") {
    const root = readFileSync(join(process.env.RUNNER_TEMP!, "live-root"), "utf8").trim();
    const dir = process.argv[4]!;
    if (shard === "rules") {
      process.exit(await generateLiveRuleInputs(dir, root));
    }
    if (shard !== "content" && shard !== "cases") throw new Error(`Rust CI: no live generator for ${shard}`);
    const [code] = await generateRules(shard, dir, root);
    process.exit(code ?? 1);
  }
  const sparse = process.env.SHRINCS_CI_SPARSE === "1";
  const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--no-deps", "--format-version=1"], { encoding: "utf8" })) as {
    packages: { name: string; targets: { kind: string[]; name: string }[] }[];
  };
  if (metadata.packages.length !== 1 || metadata.packages[0]?.name !== "shrincs-api") {
    throw new Error("Rust CI: expected a single shrincs-api package");
  }
  const names = metadata.packages[0].targets.filter(t => t.kind.includes("test")).map(t => t.name);
  const tests = rustTestShards(names).get(shard);
  if (!tests?.length) throw new Error(`Rust CI: unknown or empty shard ${shard}`);

  if (shard === "rules") {
    // Generate live content + cases inputs while Cargo compiles all rules-shard binaries.
    const dir = sparse ? process.env.RULES_DIR! : mkdtempSync(join(tmpdir(), "rules-input-"));
    const allArgs = ["test", "--locked", ...tests.flatMap(name => ["--test", name])];
    const rulesOnly = ["test", "--locked", "--test", "rules"];
    try {
      const local = sparse ? undefined : generateLiveRuleInputs(dir, REPO_ROOT);
      execFileSync("cargo", [...allArgs, "--no-run"], { stdio: "inherit" });
      const generated = local ? await local :
        execFileSync("timeout", ["180", "cat", join(dir, "status")], { encoding: "utf8" }).trim();
      if (sparse) process.stdout.write(readFileSync(join(dir, "generator.log")));
      if (String(generated) !== "0") throw new Error(`Rust CI: rules generator exited ${generated}`);
      for (const part of ["content", "cases"] as const) {
        execFileSync("cargo", rulesOnly, {
          stdio: "inherit",
          env: { ...process.env, SHRINCS_RULES_SHARD: part, SHRINCS_RULES_INPUT_DIR: dir },
        });
      }
      // Checkout the deterministic sample only after the background live-tree worktree has finished.
      if (sparse) checkoutRuleSample();
      const generatedEnv: NodeJS.ProcessEnv = { ...process.env, SHRINCS_RULES_SHARD: "generated" };
      delete generatedEnv.SHRINCS_RULES_INPUT_DIR;
      execFileSync("cargo", allArgs, { stdio: "inherit", env: generatedEnv });
    } finally {
      if (!sparse) rmSync(dir, { force: true, recursive: true });
    }
  } else if (shard === "core") {
    const other = tests.filter(name => name !== "server");
    if (other.length) {
      execFileSync("cargo", ["test", "--locked", ...other.flatMap(name => ["--test", name])], { stdio: "inherit" });
    }
    if (tests.includes("server")) {
      // The disconnect test deliberately drops a socket during a short window.
      // Give it the runner to itself, with the same timing and assertions.
      const serverArgs = ["test", "--locked", "--test", "server"];
      const disconnect = "a_client_that_goes_away";
      execFileSync("cargo", [...serverArgs, "--", "--exact", disconnect], { stdio: "inherit" });
      execFileSync("cargo", [...serverArgs, "--", "--exact", "--skip", disconnect], { stdio: "inherit" });
    }
  } else {
    execFileSync("cargo", ["test", "--locked", ...tests.flatMap(name => ["--test", name])], { stdio: "inherit" });
  }
}
