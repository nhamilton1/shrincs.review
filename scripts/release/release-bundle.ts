import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { sha256Hex } from "../package/util.ts";
import {
  ciJobs, ciRun, hostManifest, lambdaManifest, parseReleaseJson, parseReleaseManifest, ReleaseError, type ReleaseBundle,
} from "./release-json.ts";
import { runReleaseProcess } from "./release-process.ts";

const root = resolve(import.meta.dirname, "../..");
export const productionDir = join(root, "infra/envs/prod");
export const releaseDist = join(root, "dist");
const manifest = join(releaseDist, "release.json");
export const releaseHosts = ["merge-train", "api-host"] as const;
export type ReleaseHost = typeof releaseHosts[number];
export const pinPrefixes = { "api-host": "api", "merge-train": "merge_train" };
export type ReleasePin = { version: string; sha256: string };
export type ReleasePins = Record<ReleaseHost, ReleasePin>;

const common = ["bun.lock", "package.json", "scripts/package", "infra/host/pins.json", "tsconfig.base.json"];
const inputs = {
  "api-host": [...common, "rust-api/src", "rust-api/Cargo.lock", "rust-api/Cargo.toml",
    "checker/src/pin-citations.json", "infra/host", "config", "policy", "protocol", "governance", "baseline"],
  "merge-train": [...common, "infra/train/src", "infra/train-host", "checker/src", "infra/host/src",
    "infra/lambdas/lib", "infra/lambdas/merge-queue", "infra/lambdas/hygiene"],
};

export function requireRelease(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ReleaseError(message);
}

/** Record elapsed time even on failure, without reproducing command arguments. */
export async function releasePhase<T>(name: string, task: () => Promise<T>): Promise<T> {
  const start = performance.now();
  console.log("Starting", name);
  try {
    return await task();
  } finally {
    console.log(`${name}: ${((performance.now() - start) / 1000).toFixed(1)}s`);
  }
}

/** Hash archives in bounded memory, including releases with the full content tree. */
export function fileDigest(path: string): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(path, "r");
  try {
    let count: number;
    while ((count = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, count));
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

/** Publish complete private manifests and launch pins by same-directory rename. */
export function writeReleaseFile(path: string, text: string): void {
  const tmp = `${path}.${randomUUID()}`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function git(...args: string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  requireRelease(result.status === 0, `Release git ${args[0]} failed; check history and ancestry`);
  return result.stdout.trim();
}

function checkCheckout(sha: string): void {
  requireRelease(/^[a-f0-9]{40}$/.test(sha) && git("rev-parse", "HEAD") === sha, "Use the full SHA of this checkout");
  requireRelease(!git("status", "--porcelain", "--untracked-files=all"), "Use a clean release worktree");
  requireRelease(!git("ls-files", "--others", "--ignored", "--exclude-standard", "--",
    "infra/host", "infra/train-host", "infra/lambdas/*/main.ts"), "Ignored packaging inputs in release worktree");
  requireRelease(!readdirSync(productionDir).some(name => /override\.tf(?:\.json)?$|\.auto\.tfvars|^terraform\.tfvars/.test(name)),
    "Unexpected production config override");
}

/** Main's aggregate check depends on all shards. Reject skipped lanes and scope-only runs. */
export function checkReleaseJobs(jobs: typeof ciJobs.Type.jobs): void {
  for (const lane of ["check-unit", "check-rust", "check-e2e", "check", "infra"]) {
    const matches = jobs.filter(job => job.name === lane || job.name.startsWith(`${lane} (`));
    requireRelease(matches.length && matches.every(job => job.conclusion === "success"),
      `Missing or unsuccessful ${lane}: pin a fully tested platform commit`);
  }
}

/** Accept only a complete upstream main push for this exact checkout. */
export async function checkReleaseCI(commit: string, run: number): Promise<void> {
  requireRelease(Number.isSafeInteger(run) && run > 0, "Supply a valid --ci-run");
  const url = `https://api.github.com/repos/shrincsnet/shrincs.review/actions/runs/${run}`;
  const get = async (suffix: string) => {
    const response = await fetch(url + suffix, { signal: AbortSignal.timeout(20_000) });
    requireRelease(response.ok, `GitHub CI lookup failed: HTTP ${response.status}`);
    return response.text();
  };
  const ci = parseReleaseJson(ciRun, await get(""), "GitHub CI run");
  requireRelease(ci.head_sha === commit && ci.event === "push" && ci.head_branch === "main"
    && ci.path === ".github/workflows/ci.yml" && ci.conclusion === "success",
    "Expected a successful upstream main CI run for this exact SHA");
  const { jobs, total_count } = parseReleaseJson(ciJobs, await get("/jobs?per_page=100"), "GitHub CI jobs");
  requireRelease(jobs.length === total_count, "Incomplete GitHub CI job list");
  checkReleaseJobs(jobs);
}

function pinPattern(host: ReleaseHost, field: keyof ReleasePin): RegExp {
  return new RegExp(`^([ \\t]*${pinPrefixes[host]}_release_${field}[ \\t]*=[ \\t]*")([0-9a-f]+)("[ \\t]*(?:(?:#|//).*)?)$`, "gm");
}

/** Reject missing, duplicate or nonliteral launch pins. */
export function readReleasePins(text: string): ReleasePins {
  function field(host: ReleaseHost, key: keyof ReleasePin): string {
    const matches = [...text.matchAll(pinPattern(host, key))];
    const value = matches[0]?.[2];
    requireRelease(matches.length === 1 && value && (key === "version" ? /^[a-f0-9]{10,40}$/ : /^[a-f0-9]{64}$/).test(value),
      `Expected one quoted ${host} release ${key} in launch.tfvars`);
    return value;
  }
  const pin = (host: ReleaseHost) => ({ version: field(host, "version"), sha256: field(host, "sha256") });
  return { "api-host": pin("api-host"), "merge-train": pin("merge-train") };
}

/** Preserve comments and whitespace so unrelated edits remain detectable. */
export function replaceReleasePin(text: string, host: ReleaseHost, pin: ReleasePin): string {
  for (const key of ["version", "sha256"] as const) {
    text = text.replace(pinPattern(host, key), (_, left, _old, right) => left + pin[key] + right);
  }
  requireRelease(equal(readReleasePins(text)[host], pin), "Release pin replacement failed");
  return text;
}

/** On resume only independently verified pins may have advanced. */
export function checkLaunchPins(text: string, bundle: ReleaseBundle): void {
  const pins = readReleasePins(text);
  for (const host of releaseHosts) {
    const before = bundle.before[host];
    requireRelease(equal(pins[host], before) || equal(pins[host], bundle.packages[host]),
      `Another operator moved the ${host} pin; prepare again`);
    text = replaceReleasePin(text, host, before);
  }
  requireRelease(sha256Hex(Buffer.from(text)) === bundle.launch_sha256, "Launch configuration changed");
}

function changedInputs(base: string, sha: string, paths: string[]): string[] {
  git("merge-base", "--is-ancestor", base, sha);
  return git("diff", "--name-only", "--no-renames", base, sha, "--", ...paths).split("\n").filter(Boolean);
}

function changedHosts(before: ReleasePins, sha: string): ReleaseHost[] {
  return releaseHosts.filter(host => {
    const version = before[host].version;
    const base = git("rev-parse", "--verify", `${version}^{commit}`);
    requireRelease(base.startsWith(version), `Ambiguous ${host} pin`);
    const files = changedInputs(base, sha, inputs[host]);
    console.log(host, files.length ? `package (${files.length} changed inputs)` : "keep live pin");
    return files.length > 0;
  });
}

export const releaseArchive = (host: ReleaseHost, version: string) => join(releaseDist, host, `${host}-${version}.tar.gz`);

function readHostManifest(host: ReleaseHost) {
  return parseReleaseJson(hostManifest, readFileSync(join(releaseDist, host, "manifest.json"), "utf8"), `${host} manifest`);
}

function collectPackages(commit: string, hosts: ReleaseHost[]) {
  const version = commit.slice(0, 10);
  const packages: Partial<ReleasePins> = {};
  for (const host of hosts) {
    const info = readHostManifest(host);
    const path = releaseArchive(host, version);
    requireRelease(info.git_commit === commit && info.version === version && info.artifact === basename(path)
      && fileDigest(path) === info.sha256, `Wrong release or archive hash: ${host}`);
    packages[host] = { version, sha256: info.sha256 };
  }
  const index = parseReleaseJson(lambdaManifest, readFileSync(join(releaseDist, "lambda/manifest.json"), "utf8"), "Lambda manifest");
  const zips: Record<string, string> = {};
  requireRelease(index.version === version && index.functions.length, "Invalid Lambda manifest");
  for (const { zip, sha256 } of index.functions) {
    const path = join(releaseDist, "lambda", zip);
    requireRelease(/^[a-z0-9-]+\.zip$/.test(zip) && !zips[zip] && realpathSync(path) === path && fileDigest(path) === sha256,
      "Invalid or duplicate Lambda package");
    zips[zip] = sha256;
  }
  return { packages, zips };
}

/** Recompute scope and artifact hashes both before login and after approval. */
export function validateReleaseBundle(launch: string, expected: string): ReleaseBundle {
  const bytes = readFileSync(manifest);
  requireRelease(sha256Hex(bytes) === expected, "Prepared release manifest changed");
  const bundle = parseReleaseManifest(bytes.toString());
  checkCheckout(bundle.commit);
  checkLaunchPins(readFileSync(launch, "utf8"), bundle);
  const built = collectPackages(bundle.commit, changedHosts(bundle.before, bundle.commit));
  requireRelease(equal(bundle.packages, built.packages) && equal(bundle.zips, built.zips), "Build outputs differ from preparation");
  return bundle;
}

/** Only the Docker build is independent; host packagers share a Bun asset cache. */
export async function buildReleasePackages(sha: string, hosts: ReleaseHost[], buildRust: boolean,
  binary: string | undefined, trustedHash: string | undefined, run: (name: string, argv: string[]) => Promise<void>): Promise<void> {
  const api = hosts.includes("api-host");
  if (api && !buildRust) {
    requireRelease(binary && trustedHash && fileDigest(binary) === trustedHash,
      "API changed: supply --rust-api and its trusted --rust-sha256, or --build-rust");
  }
  const command = ["scripts/package/cli.ts", "--version", sha.slice(0, 10)];
  const bundles = async () => {
    await run("Lambda bundles", [...command, "--lambdas-only"]);
    if (hosts.includes("merge-train")) await run("Train archive", [...command, "--train-only"]);
  };
  const results = await Promise.allSettled([api && buildRust && run("Rust API build", ["run", "package:rust-api"]), bundles()]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
  if (!api) return;
  const rust = buildRust ? join(releaseDist, "rust-api/shrincs-api") : binary!;
  const expected = buildRust ? fileDigest(rust) : trustedHash;
  await run("API archive", [...command, "--host-only", "--download-litestream", "--rust-api", rust]);
  const info = readHostManifest("api-host");
  requireRelease(info.rust_api_sha256 === expected, "Rust binary changed");
}

/** Scope-only preparation never starts a build or opens an operator session. */
export async function prepareRelease(args: {
  launch: string; sha: string; infraBase?: string; scopeOnly?: boolean; ciRun: number;
  buildRust?: boolean; rustApi?: string; rustHash?: string;
}): Promise<void> {
  checkCheckout(args.sha);
  const text = readFileSync(args.launch, "utf8");
  const before = readReleasePins(text);
  const hosts = changedHosts(before, args.sha);
  if (args.infraBase) {
    requireRelease(/^[a-f0-9]{40}$/.test(args.infraBase), "Use the full last verified infrastructure SHA");
    const paths = changedInputs(args.infraBase, args.sha, ["infra/modules", "infra/envs/prod", "infra/bootstrap"]);
    console.log(paths.length ? `Review possible migration BEFORE login:\n${paths.join("\n")}` : "No production infrastructure source changes");
  } else console.log("Supply --infra-base to flag migration files before MFA.");
  if (args.scopeOnly) return;
  await checkReleaseCI(args.sha, args.ciRun);
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const sig of signals) process.on(sig, interrupt);
  try {
    await buildReleasePackages(args.sha, hosts, !!args.buildRust, args.rustApi, args.rustHash,
      (name, argv) => releasePhase(name, async () => {
        await runReleaseProcess("bun", argv, { cwd: root, signal: controller.signal });
      }));
    controller.signal.throwIfAborted();
  } finally {
    for (const sig of signals) process.off(sig, interrupt);
  }
  checkCheckout(args.sha);
  const bundle: ReleaseBundle = {
    commit: args.sha, ci_run: args.ciRun, launch_sha256: sha256Hex(Buffer.from(text)), before,
    ...collectPackages(args.sha, hosts),
  };
  requireRelease(readFileSync(args.launch, "utf8") === text, "Launch configuration moved during packaging");
  writeReleaseFile(manifest, JSON.stringify(bundle, null, 2) + "\n");
  console.log("Prepared", args.sha, "--manifest-sha256", fileDigest(manifest));
}
