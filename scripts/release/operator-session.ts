import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { checkPendingInstall, deployRelease, verifyRelease, type ReleaseSession } from "./deploy-release.ts";
import { connectReleaseAWS } from "./live-release.ts";
import { parseReleaseJson, releasePlan, releaseState, type ReleaseBundle } from "./release-json.ts";
import { runReleaseProcess } from "./release-process.ts";
import type { ReleaseMigration } from "./release-plan.ts";
import {
  productionDir, readReleasePins, releasePhase, requireRelease, validateReleaseBundle,
} from "./release-bundle.ts";

export interface OperatorOptions {
  migration?: ReleaseMigration;
  adminId: string; account: string; profile: string; config: string; launch: string; manifest: string;
}
const clean = { PATH: "/usr/local/bin:/usr/bin:/bin", CHECKPOINT_DISABLE: "1", AWS_EC2_METADATA_DISABLED: "true" };

/** Run on the named admin host without opening SSO or reading the operator's credential cache. */
export function operatorPreflight(args: OperatorOptions, action: "preflight" | "deploy" | "verify" = "preflight"): string {
  requireRelease(/^i-[a-f0-9]{17}$/.test(args.adminId)
    && readFileSync("/sys/devices/virtual/dmi/id/board_asset_tag", "utf8").trim() === args.adminId, "Wrong admin machine");
  requireRelease(/^\d{12}$/.test(args.account), "Expected a twelve-digit account");
  if (action !== "verify") checkPendingInstall(join(homedir(), ".local/state/shrincs-releases"));
  const checks = [
    ["tofu", "version", "OpenTofu v1.13.11"],
    ["aws", "--version", "aws-cli/2."],
    ["bun", "--version", "1.4.5"],
    ["flock", "--version", "flock "],
    ["tar", "--version", "tar "],
  ] as const;
  const missing = [];
  for (const [tool, flag, expected] of checks) {
    const result = spawnSync(tool, [flag], { env: clean, encoding: "utf8", timeout: 15_000 });
    const version = result.stdout?.split("\n")[0];
    if (result.status !== 0 || (tool === "tofu" || tool === "bun" ? version !== expected : !version?.startsWith(expected))) {
      missing.push(expected);
    }
  }
  requireRelease(!missing.length, `Admin preflight failed before MFA: ${missing.join(", ")}`);
  function setting(key: string) {
    const result = spawnSync("aws", ["configure", "get", key, "--profile", args.profile], {
      env: { ...clean, AWS_CONFIG_FILE: args.config, AWS_SHARED_CREDENTIALS_FILE: "/dev/null" },
      encoding: "utf8", timeout: 15_000,
    });
    requireRelease(result.status === 0, `Missing release profile setting: ${key}`);
    return result.stdout.trim();
  }
  const role = setting("sso_role_name");
  requireRelease(setting("sso_account_id") === args.account && /^[\w+=,.@-]+$/.test(role), "Wrong SSO profile account or role");
  console.log("Admin tools ready. SSO target:", args.account, role);
  return role;
}

/** Private, append-only milestones. Never write raw commands, SSM output, credentials or plan contents. */
export function releaseReceipt(directory: string, commit: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${commit.slice(0, 10)}-${randomUUID()}.jsonl`);
  closeSync(openSync(path, "wx", 0o600));
  console.log("Private release receipt:", path);
  const start = performance.now();
  function record(phase: string, evidence: Record<string, unknown> = {}) {
    const entry = { phase, utc: new Date().toISOString(), elapsed_s: (performance.now() - start) / 1000, ...evidence };
    const fd = openSync(path, "a");
    try {
      writeFileSync(fd, JSON.stringify(entry) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  return { path, record };
}

/** Always remove the isolated home and plan, even if the deploy-box logout itself fails. */
export async function withReleaseWorkspace(parent: string, record: ReleaseSession["record"],
  run: (work: string) => Promise<void>, logout: (work: string) => void): Promise<void> {
  const work = mkdtempSync(join(parent, "shrincs-apply."));
  try {
    await run(work);
  } finally {
    try {
      logout(work);
      console.log("Deploy-box AWS CLI logout completed");
      record("logout-complete");
    } finally {
      rmSync(work, { recursive: true, force: true });
      requireRelease(!existsSync(work), "Release session cleanup failed");
      console.log("Isolated session removed");
      record("cache-removed");
    }
  }
}

async function approveRelease(phrase: string, signal: AbortSignal) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const controller = new AbortController();
  const abort = () => controller.abort();
  terminal.on("SIGINT", abort);
  terminal.on("close", abort);
  const expiry = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(900_000)]);
  try {
    const answer = await terminal.question(`Approve with ${phrase}: `, { signal: expiry });
    requireRelease(answer === phrase && !expiry.aborted, "Approval declined");
  } finally {
    terminal.close();
  }
}

/** Hold a nonblocking kernel lock through logout. A signal cancels work, never cleanup. */
export async function runOperatorSession(action: "deploy" | "verify", args: OperatorOptions, role: string, bundle: ReleaseBundle) {
  requireRelease(process.stdin.isTTY && process.stdout.isTTY, "Use the interactive admin terminal");
  const home = homedir();
  const lock = openSync(join(home, ".shrincs-release.lock"), "a", 0o600);
  const controller = new AbortController();
  const { signal } = controller;
  const interrupt = () => controller.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const isolated = (work: string) => ({
    ...clean, HOME: work, AWS_PROFILE: args.profile, AWS_CONFIG_FILE: args.config,
    AWS_SHARED_CREDENTIALS_FILE: join(work, "empty"), AWS_PAGER: "", AWS_REGION: "us-east-1",
    TF_DATA_DIR: join(work, "tofu"), TMPDIR: work,
  });
  try {
    // On Linux the child and this process share the open file description.
    const held = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", lock], env: clean });
    requireRelease(held.status === 0, "Cannot obtain release lock; check for another operator");
    const receiptDir = join(home, ".local/state/shrincs-releases");
    if (action === "deploy") checkPendingInstall(receiptDir);
    const { record } = releaseReceipt(receiptDir, bundle.commit);
    record(action, { commit: bundle.commit, manifest_sha256: args.manifest, pins: readReleasePins(readFileSync(args.launch, "utf8")) });
    for (const sig of signals) process.on(sig, interrupt);
    await withReleaseWorkspace("/dev/shm", record, async work => {
      // Clear inherited credentials, CLI flags and plugin caches for the SDK as well as subprocesses.
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, isolated(work));
      const run = (tool: string, argv: string[], capture = false) => runReleaseProcess(tool, argv,
        { cwd: productionDir, env: isolated(work), signal, capture });
      await releasePhase("owner MFA", () => run("aws", ["sso", "login", "--no-browser", "--use-device-code"]));
      const aws = await connectReleaseAWS(args.profile, args.account, role, work, signal, args.migration);
      record("authenticated");
      const session: ReleaseSession = {
        ...aws, work, receiptDir, record, signal, account: args.account, launch: args.launch, migration: args.migration,
        state: async () => parseReleaseJson(releaseState, await run("tofu", ["state", "pull"], true), "OpenTofu state"),
        plan: async path => parseReleaseJson(releasePlan, await run("tofu", ["show", "-json", path], true), "OpenTofu plan"),
        tofu: async (...argv) => { await run("tofu", argv); },
        approve: phrase => approveRelease(phrase, signal),
        validate: () => validateReleaseBundle(args.launch, args.manifest),
      };
      await releasePhase("OpenTofu initialization", () => session.tofu("init", "-input=false", "-lockfile=readonly"));
      if (action === "deploy") await deployRelease(session, bundle);
      else await verifyRelease(session, bundle);
      signal.throwIfAborted();
      record("verified", { pins: readReleasePins(readFileSync(args.launch, "utf8")) });
    }, work => {
      const result = spawnSync("aws", ["sso", "logout"], { env: isolated(work), timeout: 60_000, killSignal: "SIGKILL" });
      requireRelease(result.status === 0, "Deploy-box SSO logout failed; confirm logout before retrying");
    });
  } finally {
    closeSync(lock);
    for (const sig of signals) process.off(sig, interrupt);
  }
}
