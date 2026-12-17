// `bun scripts/bug-credit/grant.ts --issue N --severity S --granted-by LOGIN --reason "..." [--pr N] [--kind bug|feature]
//   [--from-issue-author] [--reporter ID] [--login L] [--dry-run]`
// `bun scripts/bug-credit/grant.ts --advisory GHSA-... --reporter ID --login L --kind security --severity S ...`
// Records a maintainer's platform bug, feature or security credit in governance/bug-credits.yaml (spec: track D).
// Run it only once the fixing PR is merged (security: once the advisory is published). granted_at is always today's
// UTC date from Clock; there is no backdating, and the checker's bug-credit.order rule refuses an out-of-order entry.
// For an issue it reads the body with `gh api repos/shrincsnet/shrincs.review/issues/N` (read-only), takes the reporter
// from the API's `shrincs-report: v1` marker (or, with --from-issue-author, from a hand-filed issue's GitHub user),
// appends the entry as text (header comments stay) and checks the result with the checker's validateBugCredits before
// writing. It never writes to GitHub.
// Exit status: 0 written (or printed with --dry-run), 1 refused or failed, 2 bad usage.
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Context } from "effect";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { validateBugCredits } from "../../checker/src/governance.ts";
import { errorsOnly } from "../../checker/src/issues.ts";
import { loadGovernance } from "../../checker/src/loader.ts";
import type { GovernanceRoster } from "../../checker/src/model.ts";
import { REPO, USAGE, appendEntry, buildEntry, issueViewFromJson, parseArgs, renderEntry, type IssueView } from "./parse.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_FILE = join(REPO_ROOT, "governance/bug-credits.yaml");

export class Refused extends Schema.TaggedError<Refused>()("BugCreditGrant.Refused", {
  message: Schema.String,
  code: Schema.Number,
}) {}

/** Process boundary: the gh call, file reads and writes, the roster load and output. Tests pass a fake to `main`. */
export interface Interface {
  /** `gh api <path>` (GET only); resolves to stdout. */
  readonly ghApi: (path: string) => Promise<string>;
  readonly readText: (path: string) => string;
  readonly writeText: (path: string, text: string) => void;
  readonly loadRoster: () => GovernanceRoster;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export class Service extends Context.Service<Service, Interface>()("@shrincs/scripts/BugCreditGrant") {}

export const live: Interface = Service.of({
  ghApi: (path) =>
    new Promise((ok, no) => {
      execFile("gh", ["api", "--method", "GET", path], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) no(new Error(`gh api ${path} failed: ${stderr.trim() || error.message}`));
        else ok(stdout);
      });
    }),
  readText: (path) => readFileSync(path, "utf8"),
  writeText: (path, text) => writeFileSync(path, text, "utf8"),
  loadRoster: () => loadGovernance(REPO_ROOT),
  stdout: (text) => { process.stdout.write(text); },
  stderr: (text) => { process.stderr.write(text); },
});

const refuse = (message: string, code = 1) => Effect.fail(new Refused({ message, code }));

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** Run a synchronous boundary call; a throw becomes a refusal (exit 1) prefixed with `what`. */
const attempt = <A>(what: string, f: () => A) =>
  Effect.try({ try: f, catch: (cause) => new Refused({ message: `${what}: ${messageOf(cause)}`, code: 1 }) });

const fetchIssue = Effect.fn("BugCreditGrant.fetchIssue")(function* (issue: number) {
  const rt = yield* Service;
  const raw = yield* Effect.tryPromise({
    try: () => rt.ghApi(`repos/${REPO}/issues/${issue}`),
    catch: (cause) => new Refused({ message: messageOf(cause), code: 1 }),
  });
  const json = yield* Effect.try({
    try: () => JSON.parse(raw) as unknown,
    catch: () => new Refused({ message: `gh returned invalid JSON for issue #${issue}`, code: 1 }),
  });
  const view = issueViewFromJson(json);
  return view.ok ? view.value : yield* refuse(view.error);
});

/** Parse, read, build, append, validate, write. Returns the rendered entry. */
export const grant = Effect.fn("BugCreditGrant.grant")(function* (argv: readonly string[]) {
  const rt = yield* Service;
  const parsed = parseArgs(argv);
  if (!parsed.ok) return yield* refuse(`${parsed.error}\n${USAGE}`, 2);
  const args = parsed.value;
  const today = new Date(yield* Clock.currentTimeMillis).toISOString().slice(0, 10);
  const issue: IssueView | undefined = args.kind === "security" ? undefined : yield* fetchIssue(args.issue!);
  const built = buildEntry(args, issue, today);
  if (!built.ok) return yield* refuse(built.error);
  const entry = built.value;
  const file = args.file ?? DEFAULT_FILE;
  const text = yield* attempt(`cannot read ${file}`, () => rt.readText(file));
  const appended = appendEntry(text, entry);
  if (!appended.ok) return yield* refuse(appended.error);
  const roster = yield* attempt("cannot load governance/", () => rt.loadRoster());
  const problems = errorsOnly(validateBugCredits({ ...roster, bug_credits: appended.value.entries as GovernanceRoster["bug_credits"] }));
  if (problems.length > 0) {
    return yield* refuse(`the result would not validate:\n${problems.map((p) => `  ${p.rule}: ${p.message}`).join("\n")}`);
  }
  const rendered = renderEntry(entry);
  if (args.dryRun) {
    rt.stdout(rendered);
    return rendered;
  }
  yield* attempt(`cannot write ${file}`, () => rt.writeText(file, appended.value.text));
  rt.stdout(rendered);
  const subject = entry.kind === "security" ? entry.advisory : `#${entry.issue}`;
  rt.stderr(`bug-credit: recorded ${entry.kind} credit for ${subject} (reporter ${entry.reporter}, ${entry.severity}) in ${file}\n`);
  return rendered;
});

/** Run with a runtime and map the outcome to an exit code. */
export async function main(argv: readonly string[], runtime: Interface = live): Promise<number> {
  const exit = await Effect.runPromiseExit(grant(argv).pipe(Effect.provideService(Service, runtime)));
  if (Exit.isSuccess(exit)) return 0;
  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isSome(failure)) {
    runtime.stderr(`bug-credit: ${failure.value.message}\n`);
    return failure.value.code;
  }
  runtime.stderr(`bug-credit: unexpected failure\n${String(exit.cause)}\n`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(await main(process.argv.slice(2)));
}

export * as BugCreditGrant from "./grant.ts";
