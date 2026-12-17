// `bun run package:rust-api`: builds the Task API (rust-api/) for the API host, in a container, so that every machine with Docker
// gives the same file. The versions are in rust-api.Dockerfile. Takes about five minutes.
//   --out <path>     default dist/rust-api/shrincs-api, where `bun run package` looks for it
//   --no-cache       build everything again, to check that the result is the same
//   --x86            for a test host on this machine instead of the arm64 API host
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { RUST_API_DEFAULT, RUST_API_DOCKERFILE, rustSourceDigest, rustSourceFiles } from "./host.ts";
import { sha256Hex } from "./util.ts";

const repoRoot = resolve(import.meta.dirname, "..", "..");
const args = process.argv.slice(2);
let out = join(repoRoot, RUST_API_DEFAULT);
const extra: string[] = [];
let target = "aarch64-unknown-linux-gnu";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--x86") target = "x86_64-unknown-linux-gnu";
  else if (args[i] === "--no-cache") extra.push("--no-cache");
  else if (args[i] === "--out" && args[i + 1]) out = resolve(args[++i] as string);
  else throw new Error(`unknown option ${args[i]}`);
}
const work = mkdtempSync(join(tmpdir(), "shrincs-rust-api-"));
try {
  const context = join(work, "context");
  // Keep the repository's layout: the program embeds files outside rust-api/ by relative path (include_str!).
  for (const f of rustSourceFiles(repoRoot).filter((f) => f !== RUST_API_DOCKERFILE)) {
    const to = join(context, f);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(repoRoot, f), to);
  }
  const built = join(work, "out");
  const r = spawnSync("docker", ["build", ...extra, "--platform", "linux/amd64", "--file", join(import.meta.dirname, "rust-api.Dockerfile"), "--build-arg", `TARGET=${target}`, "--build-arg", `SOURCE=${rustSourceDigest(repoRoot)}`,
    "--output", `type=local,dest=${built}`, context], { stdio: "inherit", env: { ...process.env, DOCKER_BUILDKIT: "1" } });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error("docker build failed");
  mkdirSync(dirname(out), { recursive: true });
  copyFileSync(join(built, "shrincs-api"), out);
  console.log(`${sha256Hex(readFileSync(out))}  ${out}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
