#!/usr/bin/env bun
// Local checker (REQ-565). Same rules CI uses.
// Usage: bun checker/src/cli.ts validate [repoRoot] [--json] [--quiet-flags] [--implementer-context=<file>]
//          [--changed[=<base>]] [--path=<path>]  (scoped output: full validation, flags only for matching paths;
//          flags outside the scope are summarised as a count and all errors are still printed; both flags combine)
//        (<file>: the JSON of GET /api/v1/implementer/context-index; ADR 0025)
//        bun checker/src/cli.ts derive [repoRoot]      (prints derived outcomes as JSON, REQ-5101)
//        bun checker/src/cli.ts lint-pr-body <file> [repoRoot] [--json]
//        (runs the gate's notification lint, REQ-1218, on a PR body file BEFORE the PR is opened: once a PR exists,
//        GitHub has already created the backlink or sent the notification, protocol F5. Exit 0 clean, 1 errors.)
//        bun checker/src/cli.ts presubmit --title=<PR title> --body=<PR body file> [--branch=<branch>]
//            [--base=<ref>] [--kind=<task kind>] [--validate] [repoRoot] [--json]
//        (the gate's pull request rules on the checked-out commit BEFORE the PR is opened: branch, title, form,
//        one commit, trailers, paths, file sizes and the body lint. --validate also runs validate. It cannot
//        check the lease or ID reservations; it prints what it left out. Exit 0 clean, 1 errors.)
//
// validate, derive, atlas and rank-graveyard load the whole repository, so they first take a machine-wide validation
// slot (one at a time by default outside CI; SHRINCS_VALIDATE_CONCURRENCY, see validation-slot.ts). This file imports nothing else
// before that: the Effect runtime, the schemas and the records load only once the slot is held.
// Exit codes: 0 ok, 1 errors, 2 usage, 75 no slot within SHRINCS_VALIDATE_WAIT (default 60 s).
import { resolve } from "node:path";
import { acquireValidationSlot, bunVersionWarning, type ValidationSlot, ValidationSlotError, writeStderrLine } from "./validation-slot.ts";

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith("--"));
const cmd = positional[0] ?? "validate";

async function main(): Promise<number> {
  const bun = (process.versions as Record<string, string | undefined>).bun;
  const versionWarning = bunVersionWarning(bun);
  if (versionWarning) writeStderrLine(versionWarning);
  // Start the reporter before the validation slot and the heavy checker imports so a stalled startup (npm exec,
  // Bun compile, a slow slot holder) still leaves a timestamped diagnostic on stderr, never stdout.
  const { startProgress } = await import("./cli-progress.ts");
  const progress = startProgress(cmd);
  const rootArg = positional[cmd === "lint-pr-body" ? 2 : 1];
  const root = resolve(rootArg ?? ".");
  progress.announce(`starting (pid ${process.pid}, ${bun ? `bun ${bun}` : `node ${process.version}`}, root ${root})`);
  let slot: ValidationSlot | undefined;
  const fullLoad = cmd === "validate" || cmd === "derive" || cmd === "atlas" || cmd === "rank-graveyard";
  try {
    if (fullLoad || (cmd === "presubmit" && args.includes("--validate") && !args.includes("--json"))) {
      progress.phase("checking validation slot (SHRINCS_VALIDATE_CONCURRENCY; use off to skip)");
      try {
        slot = await acquireValidationSlot(root, cmd === "presubmit" ? "validate" : cmd);
      } catch (e) {
        if (!(e instanceof ValidationSlotError)) throw e;
        writeStderrLine(e.message);
        return e.code;
      }
    }
    progress.phase("loading checker modules");
    const { runCli } = await import("./cli-commands.ts");
    return await runCli(args, progress);
  } finally {
    progress.stop();
    slot?.release();
  }
}

process.exitCode = await main();
