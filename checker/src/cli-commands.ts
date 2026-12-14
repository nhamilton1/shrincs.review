// The checker commands behind cli.ts, loaded only once cli.ts holds a validation slot (validation-slot.ts).
// Uses synchronous streaming I/O (loader.ts) so the CLI avoids Effect/Promise/AbortSignal overhead on 25k+ files.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ImplementerContextIndex } from "./implementer-context.ts";
import type { Issue } from "./issues.ts";
import { deriveAll, defaultContext } from "./derive.ts";
import { lintNotifications } from "./lint-notify.ts";
import { loadPinDataSync, loadRepo } from "./loader.ts";
import { loadPolicy } from "./policy.ts";
import { streamChecksWhileLoading, validateContent } from "./validate.ts";

class CommandError extends Error {
  constructor(message: string, readonly code: 1 | 2) {
    super(message);
  }
}

/** Run one checker command; resolves to the process exit code. */
export async function runCli(args: string[]): Promise<number> {
  try {
    const flags = new Set(args.filter((a) => a.startsWith("--")));
    const positional = args.filter((a) => !a.startsWith("--"));
    const cmd = positional[0] ?? "validate";
    // lint-pr-body takes the body file first, then the optional repo root.
    const root = resolve((cmd === "lint-pr-body" ? positional[2] : positional[1]) ?? ".");

    if (cmd === "validate") {
      const started = performance.now();
      const icArg = args.find((a) => a.startsWith("--implementer-context="));
      let implementerContext: ImplementerContextIndex | undefined;
      if (icArg) {
        const text = readFileSync(icArg.slice("--implementer-context=".length), "utf8");
        implementerContext = (JSON.parse(text) as { context?: ImplementerContextIndex }).context ?? {};
      }
      const policy = loadPolicy(root);
      const issues: Issue[] = [];
      // Per-record checks (including pin citations) run as each record loads; bodies & pins are dropped and front matter compacted.
      const streamed = streamChecksWhileLoading(loadPinDataSync(root), policy);
      const repo = loadRepo(root, issues, undefined, streamed.onRecord);
      issues.push(...validateContent(repo, policy, { implementerContext, prechecked: streamed.results, pinIssuesByPath: streamed.pinIssuesByPath }));
      const errors = issues.filter((i) => i.level === "error");
      const warnings = issues.filter((i) => i.level === "flag");
      if (flags.has("--json")) {
        console.log(JSON.stringify({ errors, flags: warnings }, null, 2));
      } else {
        for (const i of errors) console.error(`error ${i.path}: [${i.rule}] ${i.message}`);
        if (!flags.has("--quiet-flags")) for (const i of warnings) console.warn(`flag  ${i.path}: [${i.rule}] ${i.message}`);
        const ms = Math.round(performance.now() - started);
        console.log(
          `${errors.length ? "FAIL" : "ok"}: ${errors.length} error(s), ${warnings.length} flag(s); ` +
            `${repo.tasks.length} tasks, ${repo.findings.length} findings, ${repo.pins.length} pins, ${repo.nodes.length} nodes (${ms} ms)`,
        );
      }
      return errors.length ? 1 : 0;
    } else if (cmd === "derive") {
      const policy = loadPolicy(root);
      const repo = loadRepo(root);
      console.log(JSON.stringify(deriveAll(repo, defaultContext(policy, repo)), null, 2));
      return 0;
    } else if (cmd === "lint-pr-body") {
      const file = positional[1];
      if (!file) {
        throw new CommandError("usage: bun checker/src/cli.ts lint-pr-body <file> [repoRoot] [--json]", 2);
      }
      let body: string;
      try {
        body = readFileSync(file, "utf8");
      } catch (e) {
        throw new CommandError(`cannot read ${file}: ${(e as Error).message}`, 2);
      }
      const errors = lintNotifications(body, "PR body", loadPolicy(root).contentLint.upstream_orgs);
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
    } else {
      throw new CommandError(`unknown command: ${cmd} (expected validate, derive or lint-pr-body)`, 2);
    }
  } catch (error) {
    console.error((error as Error).message);
    return error instanceof CommandError ? error.code : 1;
  }
}
