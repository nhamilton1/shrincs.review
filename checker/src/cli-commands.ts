// The checker commands behind cli.ts, loaded only once cli.ts holds a validation slot (validation-slot.ts).
import { resolve } from "node:path";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type { ImplementerContextIndex } from "./implementer-context.ts";
import type { Issue } from "./issues.ts";
import { deriveAll, defaultContext } from "./derive.ts";
import { lintNotifications } from "./lint-notify.ts";
import { CheckoutFiles, checkoutLayer, loadCheckout, loadPinData } from "./repo-load.ts";
import { loadPolicy } from "./policy.ts";
import { streamChecksWhileLoading, validateContent } from "./validate.ts";

class CommandError extends Data.TaggedError("Checker.CommandError")<{ message: string; code: 1 | 2 }> {}

const checked = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => new CommandError({ message: (cause as Error).message, code: 1 }),
  });

const command = (args: string[]) => Effect.gen(function* () {
  const files = yield* CheckoutFiles;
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
      const text = yield* files.read(icArg.slice("--implementer-context=".length));
      implementerContext = yield* checked(() => (JSON.parse(text) as { context?: ImplementerContextIndex }).context ?? {});
    }
    const policy = yield* checked(() => loadPolicy(root));
    const issues: Issue[] = [];
    // Per-record checks run as each record loads; bodies are dropped and front matter is compacted to cross-record fields.
    const streamed = streamChecksWhileLoading(yield* loadPinData(root), policy);
    const repo = yield* loadCheckout(root, { issues, order: "cli", onRecord: streamed.onRecord });
    issues.push(...(yield* checked(() => validateContent(repo, policy, { implementerContext, prechecked: streamed.results }))));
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
    const policy = yield* checked(() => loadPolicy(root));
    const repo = yield* loadCheckout(root, { order: "cli" });
    console.log(yield* checked(() => JSON.stringify(deriveAll(repo, defaultContext(policy, repo)), null, 2)));
    return 0;
  } else if (cmd === "lint-pr-body") {
    const file = positional[1];
    if (!file) {
      return yield* Effect.fail(new CommandError({ message: "usage: bun checker/src/cli.ts lint-pr-body <file> [repoRoot] [--json]", code: 2 }));
    }
    const body = yield* files.read(file).pipe(Effect.mapError((e) => new CommandError({ message: `cannot read ${file}: ${e.message}`, code: 2 })));
    const errors = yield* checked(() => lintNotifications(body, "PR body", loadPolicy(root).contentLint.upstream_orgs));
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
    return yield* Effect.fail(new CommandError({ message: `unknown command: ${cmd} (expected validate, derive or lint-pr-body)`, code: 2 }));
  }
});

/** Run one checker command; resolves to the process exit code. */
export function runCli(args: string[]): Promise<number> {
  return Effect.runPromise(
    command(args).pipe(
      Effect.provide(checkoutLayer),
      Effect.catch((error) => {
        console.error(error.message);
        return Effect.succeed(error instanceof CommandError ? error.code : 1);
      }),
    ),
  );
}
