// Run from rust-api/. Cargo, not a checked-in list of filenames, discovers the integration tests.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const integrationShards = ["a", "b", "c", "d"] as const;

/** Distribute all Cargo integration test targets; group the tests using sampled records. */
export function rustTestShards(names: string[]): Map<string, string[]> {
  const groups = new Map<string, string[]>([
    ["snapshot", ["snapshot"]], ["replay", ["replay"]], ["server", ["server"]],
    ["a", []], ["b", []], ["c", []], ["d", ["content_sync_lock"]],
    ["generated", ["rules", "import_prepared", "kat_pin"]], ["content", ["rules"]], ["cases", ["rules"]],
  ]);
  const assigned = new Set([...groups.values()].flat());
  for (const name of assigned) {
    if (!names.includes(name)) throw new Error(`Rust CI: missing Cargo test target ${name}`);
  }
  let i = 0;
  for (const name of names.toSorted()) {
    if (!assigned.has(name)) groups.get(integrationShards[i++ % integrationShards.length]!)!.push(name);
  }
  return groups;
}

// Match tests/rules/main.rs::sample (200 sorted entries), plus kat_pin's task.
// import_prepared also needs the first 40 Markdown files in graveyard.
function checkoutRuleSample() {
  const git = (args: string[]) => execFileSync("git", ["-C", "..", ...args], { encoding: "utf8", maxBuffer: 16 << 20 });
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
  execFileSync("git", ["-C", "..", "sparse-checkout", "set", "--no-cone", "--stdin"], { input: patterns.join("\n") + "\n" });
}

function generateRules(shard: string, dir: string, root: string) {
  if (shard !== "content" && shard !== "cases") throw new Error(`Rust CI: no live generator for ${shard}`);
  const count = (shard === "cases" ? 1500 : 0) * Number(process.env.RULES_SCALE ?? 1);
  const seed = process.env.RULES_SEED ?? "1";
  if (!/^\d+$/.test(seed)) throw new Error("Rust CI: expected a numeric RULES_SEED");
  const out = join(dir, `${shard}-${count}-${seed}.jsonl`);
  return once(spawn(process.execPath, [`tests/rules/${shard}.ts`, out, String(count), seed, root], { stdio: "inherit" }), "close");
}

if (import.meta.main) {
  const shard = process.argv[2]!;
  if (process.argv[3] === "generate") {
    const root = readFileSync(join(process.env.RUNNER_TEMP!, "live-root"), "utf8").trim();
    const [code] = await generateRules(shard, process.argv[4]!, root);
    process.exit(code ?? 1);
  }
  const sparse = process.env.SHRINCS_CI_SPARSE === "1";
  if (sparse && shard === "generated") checkoutRuleSample();
  const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--no-deps", "--format-version=1"], { encoding: "utf8" })) as {
    packages: { name: string; targets: { kind: string[]; name: string }[] }[];
  };
  if (metadata.packages.length !== 1 || metadata.packages[0]?.name !== "shrincs-api") {
    throw new Error("Rust CI: expected a single shrincs-api package");
  }
  const names = metadata.packages[0].targets.filter(t => t.kind.includes("test")).map(t => t.name);
  const tests = rustTestShards(names).get(shard);
  if (!tests?.length) throw new Error(`Rust CI: unknown or empty shard ${shard}`);
  if (tests.includes("rules")) process.env.SHRINCS_RULES_SHARD = shard;
  const args = ["test", "--locked", ...tests.flatMap(name => ["--test", name])];
  if (shard === "content" || shard === "cases") {
    // Generate from this checkout while Cargo compiles. A private directory per invocation
    // prevents stale inputs; the harness verifies the part, count and seed via the filename.
    const dir = sparse ? process.env.RULES_DIR! : mkdtempSync(join(tmpdir(), "rules-input-"));
    try {
      const local = sparse ? undefined : generateRules(shard, dir, resolve(".."));
      execFileSync("cargo", [...args, "--no-run"], { stdio: "inherit" });
      const generated = local ? (await local)[0] :
        execFileSync("timeout", ["180", "cat", join(dir, "status")], { encoding: "utf8" }).trim();
      if (sparse) process.stdout.write(readFileSync(join(dir, "generator.log")));
      if (String(generated) !== "0") throw new Error(`Rust CI: ${shard} generator exited ${generated}`);
      execFileSync("cargo", args, { stdio: "inherit", env: { ...process.env, SHRINCS_RULES_INPUT_DIR: dir } });
    } finally {
      if (!sparse) rmSync(dir, { force: true, recursive: true });
    }
  } else if (shard === "server") {
    // The disconnect test deliberately drops a socket during a short window.
    // Give it the runner to itself, with the same timing and assertions.
    const disconnect = "a_client_that_goes_away";
    execFileSync("cargo", [...args, "--", "--exact", disconnect], { stdio: "inherit" });
    execFileSync("cargo", [...args, "--", "--exact", "--skip", disconnect], { stdio: "inherit" });
  } else {
    execFileSync("cargo", args, { stdio: "inherit" });
  }
}
