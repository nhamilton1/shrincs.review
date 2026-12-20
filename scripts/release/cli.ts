// Operator-only releases from a pinned worktree. See infra/AGENTS.md.
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { operatorPreflight, runOperatorSession, type OperatorOptions } from "./operator-session.ts";
import {
  checkReleaseCI, prepareRelease, productionDir, requireRelease, validateReleaseBundle,
} from "./release-bundle.ts";
import { ReleaseError } from "./release-json.ts";
import { brokerReservations } from "./release-plan.ts";

const usage = `bun run release:prepare --sha SHA [--launch FILE] [--infra-base SHA] [--scope-only | --ci-run ID]
                        [--build-rust | --rust-api FILE --rust-sha256 HASH]
bun run release:{preflight,deploy,verify} [--launch FILE] --manifest-sha256 HASH
                        --admin-id ID --account ACCOUNT --profile NAME --config FILE
                        [--migration broker-concurrency]`;
const text = { type: "string" } as const;
const flag = { type: "boolean" } as const;

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) return console.log(usage);
  requireRelease(process.versions.bun === "1.4.5", "Use the pinned Bun 1.4.5");
  const launch = (path?: string) => realpathSync(path ?? join(productionDir, "launch.tfvars"));
  if (action === "prepare") {
    const { values: v } = parseArgs({ args, options: {
      launch: text, sha: text, "infra-base": text, "ci-run": text, "scope-only": flag,
      "build-rust": flag, "rust-api": text, "rust-sha256": text,
    } });
    requireRelease(v.sha && !(v["build-rust"] && v["rust-api"]), usage);
    await prepareRelease({
      launch: launch(v.launch), sha: v.sha, ciRun: Number(v["ci-run"]), infraBase: v["infra-base"],
      scopeOnly: v["scope-only"], buildRust: v["build-rust"], rustApi: v["rust-api"], rustHash: v["rust-sha256"],
    });
    return;
  }
  const { values: v } = parseArgs({ args, options: {
    launch: text, "manifest-sha256": text, "admin-id": text, account: text, profile: text, config: text, migration: text,
  } });
  requireRelease((action === "preflight" || action === "deploy" || action === "verify")
    && v["manifest-sha256"] && v["admin-id"] && v.account && v.profile && v.config, usage);
  requireRelease(v.migration === undefined || v.migration === "broker-concurrency", usage);
  const options: OperatorOptions = {
    migration: v.migration,
    launch: launch(v.launch), manifest: v["manifest-sha256"], adminId: v["admin-id"], account: v.account,
    profile: v.profile, config: realpathSync(v.config),
  };
  const role = operatorPreflight(options, action);
  if (options.migration) console.log("Selected #118195 broker concurrency migration:",
    brokerReservations.map(b => `${b.key} ${b.before}→${b.after}`).join(", "));
  const bundle = validateReleaseBundle(options.launch, options.manifest);
  if (action !== "verify") await checkReleaseCI(bundle.commit, bundle.ci_run);
  console.log("Checked", bundle.commit, "CI run", bundle.ci_run, "host packages:", Object.keys(bundle.packages));
  if (action === "preflight") {
    console.log("Local preflight passed without login. Live drift, backups and the saved plan require the owner session.");
    return;
  }
  await runOperatorSession(action, options, role, bundle);
}

process.umask(0o077);
main().catch((error: unknown) => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const message = error instanceof ReleaseError ? error.message
    : code === "ENOENT" ? "Missing file or command. Check --launch, --config, build outputs and installed tools."
    : error instanceof TypeError && code?.startsWith("ERR_PARSE_ARGS") ? usage
    : error instanceof Error ? error.name : "Unknown error";
  console.error("Release stopped:", message);
  process.exitCode = 1;
});
