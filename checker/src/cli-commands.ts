// The checker commands behind cli.ts, loaded only once cli.ts holds a validation slot (validation-slot.ts).
// Uses synchronous streaming I/O (loader.ts) so the CLI avoids Effect/Promise/AbortSignal overhead on 25k+ files.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import type { DuplicateHits, DuplicateSearch } from "./follow-ups.ts";
import type { ImplementerContextIndex } from "./implementer-context.ts";
import type { Issue } from "./issues.ts";
import { buildKnowledgeAtlas, planDigestShards, rankGraveyardForReverification } from "./knowledge-web.ts";
import { STRATA, type Stratum } from "./model.ts";
import { deriveAll, defaultContext } from "./derive.ts";
import { type ProgressReporter, startProgress } from "./cli-progress.ts";
import { lintNotifications } from "./lint-notify.ts";
import { loadRepo } from "./loader.ts";
import { loadPolicy } from "./policy.ts";
import { NOT_CHECKED, PresubmitUsageError, presubmitFromGit } from "./presubmit.ts";
import { loadValidatedRepoAsync } from "./validate-cache.ts";
import { type ValidateOptions, validateContent, validateContentInParallel } from "./validate.ts";
import {
  changedRepoPaths,
  parseValidateScopeFlags,
  resolveValidateScopePaths,
  scopeValidationFlags,
  ValidateScopeUsageError,
} from "./validate-scope.ts";

class CommandError extends Error {
  constructor(message: string, readonly code: 1 | 2) {
    super(message);
  }
}

async function searchDuplicates(input: DuplicateSearch): Promise<[DuplicateHits, DuplicateHits]> {
  const run = async (workerData: DuplicateSearch | Pick<DuplicateSearch, "proposals" | "policy">) => {
    const worker = new Worker(new URL("./validate-duplicates-worker.ts", import.meta.url), { workerData });
    try {
      return await new Promise<DuplicateHits>((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("messageerror", reject);
        worker.once("exit", code => reject(new Error(`Duplicate search worker exited without results (${code})`)));
      });
    } finally {
      await worker.terminate();
    }
  };
  return Promise.all([run(input), run({ proposals: input.proposals, policy: input.policy })]);
}

/** `validate`: the record rules on the whole tree at `root`. Resolves to the exit code. */
async function runValidate(root: string, args: string[], flags: Set<string>, sharedProgress?: ProgressReporter): Promise<number> {
  const started = performance.now();
  const progress = sharedProgress ?? startProgress("validate");
  try {
    progress.phase("reading options and policy", true);
    const scopeFlags = parseValidateScopeFlags(args);
    const scopePaths = scopeFlags ? resolveValidateScopePaths(root, scopeFlags) : undefined;
    const icArg = args.find((a) => a.startsWith("--implementer-context="));
    let implementerContext: ImplementerContextIndex | undefined;
    if (icArg) {
      const text = readFileSync(icArg.slice("--implementer-context=".length), "utf8");
      implementerContext = (JSON.parse(text) as { context?: ImplementerContextIndex }).context ?? {};
    }
    progress.phase("loading policy", true);
    const policy = loadPolicy(root);
    const issues: Issue[] = [];
    // Bounded async I/O + cross-worktree SQLite cache (when enabled) + streamed per-record checks & compaction.
    progress.phase(`loading repository records from ${root}`, true);
    const { repo, prechecked, pinIssuesByPath } = await loadValidatedRepoAsync(root, policy, issues, {
      onProgress: (phase) => progress.phase(phase),
    });
    progress.phase(
      `loaded ${repo.tasks.length} tasks, ${repo.findings.length} findings, ${repo.nodes.length} nodes; running validation checks`,
      true,
    );
    const isPresubmitValidate = flags.has("--validate");
    const options: ValidateOptions = {
      citationSubmissionPaths: new Set(
        isPresubmitValidate
          ? changedRepoPaths(root, args.find((a) => a.startsWith("--base="))?.slice("--base=".length))
          : scopePaths
            ? [...scopePaths]
            : [],
      ),
      ...((isPresubmitValidate || Boolean(scopePaths)) ? { submissionDate: new Date().toISOString().slice(0, 10) } : {}),
      implementerContext,
      prechecked,
      pinIssuesByPath,
      onProgress: (phase) => progress.phase(phase, true),
    };
    const parallel = process.versions.bun && process.env.SHRINCS_VALIDATE_WORKERS === "4" && repo.tasks.length > 1000;
    issues.push(...(parallel
      ? await validateContentInParallel(repo, policy, options, searchDuplicates)
      : validateContent(repo, policy, options)));
    progress.phase("writing result", true);
    const errors = issues.filter((i) => i.level === "error");
    const warnings = issues.filter((i) => i.level === "flag");
    const { visible: scopedFlags, outsideScope } = scopePaths
      ? scopeValidationFlags(warnings, scopePaths)
      : { visible: warnings, outsideScope: 0 };
    if (flags.has("--json")) {
      const payload = scopePaths
        ? { errors, flags: scopedFlags, flags_outside_scope: outsideScope }
        : { errors, flags: warnings };
      console.log(JSON.stringify(payload, null, 2));
    } else {
      for (const i of errors) console.error(`error ${i.path}: [${i.rule}] ${i.message}`);
      if (!flags.has("--quiet-flags")) for (const i of scopedFlags) console.warn(`flag  ${i.path}: [${i.rule}] ${i.message}`);
      const ms = Math.round(performance.now() - started);
      const flagSummary = scopePaths
        ? `${scopedFlags.length} of ${warnings.length} flag(s) shown (${outsideScope} outside scope)`
        : `${warnings.length} flag(s)`;
      console.log(
        `${errors.length ? "FAIL" : "ok"}: ${errors.length} error(s), ${flagSummary}; ` +
          `${repo.tasks.length} tasks, ${repo.findings.length} findings, ${repo.pins.length} pins, ${repo.nodes.length} nodes (${ms} ms)`,
      );
    }
    return errors.length ? 1 : 0;
  } finally {
    progress.stop();
  }
}

/** Run one checker command; resolves to the process exit code. */
export async function runCli(args: string[], sharedProgress?: ProgressReporter): Promise<number> {
  try {
    const flags = new Set(args.filter((a) => a.startsWith("--")));
    const positional = args.filter((a) => !a.startsWith("--"));
    const cmd = positional[0] ?? "validate";
    // lint-pr-body takes the body file first, then the optional repo root.
    const root = resolve((cmd === "lint-pr-body" ? positional[2] : positional[1]) ?? ".");

    if (cmd === "validate") {
      return await runValidate(root, args, flags, sharedProgress);
    } else if (cmd === "derive") {
      const progress = sharedProgress ?? startProgress("derive");
      try {
        progress.phase("loading policy and repository records", true);
        const policy = loadPolicy(root);
        const repo = loadRepo(root);
        progress.phase(`derived input loaded (${repo.tasks.length} tasks, ${repo.findings.length} findings); deriving outcomes`, true);
        console.log(JSON.stringify(deriveAll(repo, defaultContext(policy, repo)), null, 2));
        return 0;
      } finally {
        progress.stop();
      }
    } else if (cmd === "lint-pr-body") {
      const progress = sharedProgress ?? startProgress("lint-pr-body");
      try {
        const file = positional[1];
        if (!file) {
          throw new CommandError("usage: bun checker/src/cli.ts lint-pr-body <file> [repoRoot] [--json]", 2);
        }
        progress.phase(`reading policy and ${file}`, true);
        let body: string;
        try {
          body = readFileSync(file, "utf8");
        } catch (e) {
          throw new CommandError(`cannot read ${file}: ${(e as Error).message}`, 2);
        }
        const errors = lintNotifications(body, "PR body", loadPolicy(root).contentLint.upstream_orgs);
        progress.phase("writing result", true);
        if (flags.has("--json")) {
          console.log(JSON.stringify({ errors }, null, 2));
        } else {
          for (const i of errors) console.error(`error ${i.path}: [${i.rule}] ${i.message}`);
          console.log(
            errors.length
              ? `FAIL: ${errors.length} error(s) in ${file}; fix them before opening the PR (protocol F5)`
              : `ok: ${file} creates no mention, cross-reference or upstream backlink`,
          );
        }
        return errors.length ? 1 : 0;
      } finally {
        progress.stop();
      }
    } else if (cmd === "presubmit") {
      const usage = "usage: bun checker/src/cli.ts presubmit --title=<PR title> --body=<PR body file> [--branch=<branch>] [--base=<ref>] [--kind=<task kind>] [--validate] [repoRoot] [--json]";
      const value = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
      const title = value("title");
      const bodyFile = value("body");
      if (!title || !bodyFile) throw new CommandError(usage, 2);
      let body: string;
      try {
        body = readFileSync(bodyFile, "utf8");
      } catch (e) {
        throw new CommandError(`cannot read ${bodyFile}: ${(e as Error).message}`, 2);
      }
      const progress = sharedProgress ?? startProgress("presubmit");
      let result;
      try {
        progress.phase("loading policy");
        const policy = loadPolicy(root);
        progress.phase("checking branch, commits and changed files", true);
        result = presubmitFromGit({ root, title, body, branch: value("branch"), base: value("base"), kind: value("kind"), progress }, policy);
        progress.phase("writing result");
      } catch (e) {
        if (e instanceof PresubmitUsageError) throw new CommandError(e.message, 2);
        throw e;
      } finally {
        progress.stop();
      }
      // The JSON form prints one document, so the tree check runs only in the plain form.
      const validated = flags.has("--validate") && !flags.has("--json");
      const notChecked = [...result.notes, ...NOT_CHECKED, ...(validated ? [] : ["the record rules on the whole tree: run `bun run validate`, or pass --validate"])];
      if (flags.has("--json")) {
        console.log(JSON.stringify({ errors: result.errors, not_checked: notChecked }, null, 2));
      } else {
        for (const i of result.errors) console.error(`error ${i.path}: [${i.rule}] ${i.message}`);
        console.log(result.errors.length ? `FAIL: ${result.errors.length} error(s) in the pull request as it would be opened` : "ok: branch, title, form, commit, trailers and paths pass the gate's pull request rules");
        console.log("Not checked here:");
        for (const n of notChecked) console.log(`- ${n}`);
      }
      const tree = validated ? await runValidate(root, args, flags) : 0;
      return result.errors.length || tree ? 1 : 0;
    } else if (cmd === "rank-graveyard") {
      const progress = sharedProgress ?? startProgress("rank-graveyard");
      try {
        const value = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
        const strataArg = value("strata");
        const strata = strataArg
          ? strataArg.split(",").map((s) => s.trim()).filter((s): s is Stratum => (STRATA as readonly string[]).includes(s))
          : undefined;
        const limit = value("limit") ? Number(value("limit")) : undefined;
        progress.phase("loading policy and repository records", true);
        const policy = loadPolicy(root);
        const repo = loadRepo(root);
        progress.phase(`building knowledge atlas over ${repo.nodes.length} nodes`, true);
        const atlas = buildKnowledgeAtlas(repo, { policy, computeAllShas: flags.has("--shards") });
        progress.phase("ranking graveyard records", true);
        const ranked = rankGraveyardForReverification(repo, atlas, { strata, limit });
        if (flags.has("--jsonl")) {
          for (const r of ranked) console.log(JSON.stringify(r));
        } else {
          console.log(JSON.stringify({ baseline: atlas.baseline, total: ranked.length, items: ranked }, null, 2));
        }
        return 0;
      } finally {
        progress.stop();
      }
    } else if (cmd === "atlas") {
      const progress = sharedProgress ?? startProgress("atlas");
      try {
        const value = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
        const only = value("stratum") as Stratum | undefined;
        progress.phase("loading policy and repository records", true);
        const policy = loadPolicy(root);
        const repo = loadRepo(root);
        progress.phase(`building knowledge atlas over ${repo.nodes.length} nodes`, true);
        const atlas = buildKnowledgeAtlas(repo, { policy, computeAllShas: flags.has("--shards") });
        const strataOut = only && (STRATA as readonly string[]).includes(only) ? { [only]: atlas.strata[only] } : atlas.strata;
        const shards = flags.has("--shards") ? planDigestShards(atlas) : undefined;
        console.log(JSON.stringify({ baseline: atlas.baseline, strata: strataOut, ...(shards ? { shards_total: shards.length, shards } : {}) }, null, 2));
        return 0;
      } finally {
        progress.stop();
      }
    } else {
      throw new CommandError(`unknown command: ${cmd} (expected validate, derive, lint-pr-body, presubmit, rank-graveyard or atlas)`, 2);
    }
  } catch (error) {
    console.error((error as Error).message);
    return error instanceof CommandError || error instanceof ValidateScopeUsageError ? 2 : 1;
  }
}
