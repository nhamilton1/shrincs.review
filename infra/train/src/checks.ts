// The checks a record-only merge group runs today (ci.yml `queue-build` + `queue-test` with records=true), run once per
// batch on the combined tree (ADR 5098). Executed by the checker (no network): the daemon fetched the implementer
// context index and installed node_modules beforehand.
import { spawn } from "node:child_process";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const StepName = Schema.Literals(["validate", "seed-baseline"]);
export type StepName = typeof StepName.Type;

export interface CheckStep {
  readonly name: StepName;
  readonly argv: readonly string[];
}

/**
 * ci.yml's commands. `contextFile` null = the index was unavailable (ci.yml then checks shape only). `--quiet-flags`
 * only leaves the warnings out of the output (about 1 MB on main); errors and the exit code are the same.
 */
export function recordGroupSteps(contextFile: string | null): ReadonlyArray<CheckStep> {
  return [
    { name: "validate", argv: ["bun", "run", "validate", "--quiet-flags", ...(contextFile ? [`--implementer-context=${contextFile}`] : [])] },
    // `bun x` is `bunx` (ci.yml's command); the release ships bin/bun only, not the bunx alias.
    // `--configLoader native` avoids Vite writing `vitest.config.ts.timestamp-*.mjs` into the read-only batch worktree
    // (`ReadOnlyPaths=/var/lib/shrincs-train/work` in shrincs-train-checker.service).
    { name: "seed-baseline", argv: ["bun", "x", "vitest", "run", "--configLoader", "native", "scripts/test/seed.test.ts", "scripts/test/baseline-r1.test.ts", "scripts/test/baseline-r3.test.ts", "scripts/test/baseline-r4.test.ts"] },
  ];
}

export const StepResult = Schema.Struct({
  name: StepName,
  ok: Schema.Boolean,
  code: Schema.Number,
  ms: Schema.Number,
  /** The last 512 KiB of combined output: the failing record IDs are read from here. */
  tail: Schema.String,
});
export interface StepResult extends Schema.Schema.Type<typeof StepResult> {}

export const CheckOutcome = Schema.Struct({
  ok: Schema.Boolean,
  steps: Schema.Array(StepResult),
});
export interface CheckOutcome extends Schema.Schema.Type<typeof CheckOutcome> {}

// One validate error is about 400 bytes and a batch of 300 can have one per PR.
const TAIL = 512 * 1024;

const ALLOWED_CHECK_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "NODE_ENV",
  "BUN_INSTALL",
  "BUN_INSTALL_CACHE_DIR",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "NO_COLOR",
  "CI",
  // Checker validate SQLite/worker caches and Vitest disk module cache (shrincs-train-checker.service & checker-main.ts).
  // Stripping these broke both caches on 2026-12-25: validate ran ~105-126s and seed-baseline ~48s (319s checks/cycle).
  "SHRINCS_VALIDATE_CACHE",
  "SHRINCS_VALIDATE_CACHE_DIR",
  "SHRINCS_VALIDATE_WORKERS",
  "SHRINCS_VALIDATE_BATCH_DIR",
  "SHRINCS_VITEST_CACHE_DIR",
  "SHRINCS_VITEST_MAX_WORKERS",
  "VITEST_FS_MODULE_CACHE_PATH",
]);

/** Build an explicit non-secret child environment so untrusted PR trees never inherit operator tokens (e.g. GH_TOKEN, AWS_*). */
export function sanitizeCheckEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string") continue;
    if (ALLOWED_CHECK_ENV_KEYS.has(k)) out[k] = v;
  }
  return out;
}

export const runStep = Effect.fn("TrainChecks.runStep")(function* (
  step: CheckStep,
  cwd: string,
  env: Record<string, string>,
  timeoutMs = 10 * 60_000,
) {
  const start = yield* Clock.currentTimeMillis;
  const childEnv = sanitizeCheckEnv(env);
  const runChild = Effect.callback<StepResult>((resume) => {
    const [bin, ...args] = step.argv;
    const child = spawn(bin!, args, { cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let out = "";
    const take = (b: Buffer) => {
      out = (out + b.toString("utf8")).slice(-TAIL);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (e) => {
      resume(Effect.map(Clock.currentTimeMillis, (now) => ({
        name: step.name,
        ok: false,
        code: -1,
        ms: now - start,
        tail: String(e),
      })));
    });
    child.on("close", (code) => {
      resume(Effect.map(Clock.currentTimeMillis, (now) => ({
        name: step.name,
        ok: code === 0,
        code: code ?? -1,
        ms: now - start,
        tail: out,
      })));
    });
    return Effect.sync(() => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
        }
      }
      child.kill("SIGKILL");
    });
  });

  const timed = yield* Effect.timeoutOption(runChild, Duration.millis(timeoutMs));
  if (Option.isSome(timed)) return timed.value;
  const now = yield* Clock.currentTimeMillis;
  return { name: step.name, ok: false, code: -1, ms: now - start, tail: "step timed out" } satisfies StepResult;
});

/** Both steps run in parallel, as `queue-build` and `queue-test` do on separate runners. */
export const runRecordGroupChecks = Effect.fn("TrainChecks.runRecordGroupChecks")(function* (
  cwd: string,
  env: Record<string, string>,
  contextFile: string | null,
) {
  const steps = yield* Effect.forEach(
    recordGroupSteps(contextFile),
    (s) => runStep(s, cwd, env),
    { concurrency: "unbounded" },
  );
  return { ok: steps.every((s) => s.ok), steps } satisfies CheckOutcome;
});

const ERROR_LINE = /^error ([^\s:]+): (.*)$/gm;
const RECORD_ID_IN_PATH = /(?:^|\/)((?:GRV|FND|LEAD|REV|COV)-\d+)(?:\/|\.md$)/;
const FOLLOW_UP_DUP_ID = /\[follow-up\.duplicate\].*\bduplicates\s+(?:LEAD-auto-)?((?:GRV|FND|LEAD|REV|COV)-\d+)/;
const FOLLOW_UP_PROMOTED_TWICE_ID = /\[follow-up\.promoted-twice\].*\balready promoted by\s+((?:GRV|FND|LEAD|REV|COV)-\d+)/;
const PRIOR_WORK_CITED_IDS = /\[prior-work\.citation-required\].*\(([^)]+)\)/;
const SINGLE_RECORD_ID = /^(?:GRV|FND|COV)-\d+$/;

/**
 * The added paths a failed step blames, each with its reason. `validate` prints `error <path>: [rule] message`; only
 * that path is at fault when it is one the batch added. The message can name other records (a citation error lists the
 * earlier ones) and warnings name records that are fine: matching the whole output refused 38 good PRs on 2026-12-15.
 *
 * Exception for whole-tree cross-record collisions whose reported `<path>` is already on `main` (not in `added`): when
 * an older-dated PR collides with a newer already-merged record on `main` (incident 2026-12-20: PR #96965 / GRV-081008
 * created 2026-12-19 collided with already-merged FND-131469 created 2026-12-20), `validate` sorts by `created` and
 * prints the error on the already-merged `main` path. For `[follow-up.duplicate]`, `[follow-up.promoted-twice]`, and
 * `[prior-work.citation-required]`, if the message names a record ID added by this batch, blame that batch-added path
 * so the offending PR is dropped instead of triggering blind batch halving.
 */
export function failingRecordPaths(step: Pick<StepResult, "name" | "tail">, added: Iterable<string>): Map<string, string> {
  const out = new Map<string, string>();
  const paths = new Set(added);
  if (step.name === "validate") {
    const addedById = new Map<string, string>();
    for (const p of paths) {
      const m = RECORD_ID_IN_PATH.exec(p);
      if (m && !addedById.has(m[1]!)) addedById.set(m[1]!, p);
    }
    for (const [, path, message] of step.tail.matchAll(ERROR_LINE)) {
      if (paths.has(path!)) {
        if (!out.has(path!)) out.set(path!, message!.slice(0, 300));
        continue;
      }
      const dupMatch = FOLLOW_UP_DUP_ID.exec(message!) ?? FOLLOW_UP_PROMOTED_TWICE_ID.exec(message!);
      if (dupMatch) {
        const culpritPath = addedById.get(dupMatch[1]!);
        if (culpritPath && !out.has(culpritPath)) {
          out.set(culpritPath, `conflicts with ${path}: ${message}`.slice(0, 300));
        }
        continue;
      }
      const citeMatch = PRIOR_WORK_CITED_IDS.exec(message!);
      if (citeMatch) {
        for (const rawId of citeMatch[1]!.split(",")) {
          const id = rawId.trim();
          if (!SINGLE_RECORD_ID.test(id)) continue;
          const culpritPath = addedById.get(id);
          if (culpritPath && !out.has(culpritPath)) {
            out.set(culpritPath, `conflicts with ${path}: ${message}`.slice(0, 300));
          }
        }
      }
    }
  } else {
    for (const p of paths) if (step.tail.includes(p)) out.set(p, `named in the ${step.name} output`);
  }
  return out;
}

// oxlint-disable-next-line no-control-regex -- ANSI CSI sequences start with the ESC control character.
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
// Lines with no letters or digits (`}`, `]`, `---`, `^`, a Vitest rule) never explain a failure.
const PUNCTUATION_ONLY = /^[^\p{L}\p{N}]+$/u;
// Node/Bun/V8 and Vitest stack-frame tails.
const STACK_FRAME = /^(?:at(?:\s|$)|❯\s)/;
// Error-object property dumps (after a stack trace), e.g. `errno: -13,` or `code: 'EACCES',`.
// Deliberately excludes CLI error prefixes such as `error:`, `message:`, and `reason:` so real error headers are kept.
const ERROR_PROPERTY_DUMP =
  /^(?:[{}[\],]+|(?:errno|code|syscall|path|dest|src|stack|cause|statusCode|signal|exitCode|stdout|stderr|constructor|actual|expected|operator|bytesParsed|column|line|fileName|generatedMessage|showDiff|diff):\s*)/;
const ERROR_CODE =
  /\b(?:E(?:ACCES|PERM|NOENT|EXIST|NOTDIR|ISDIR|NOSPC|ROFS|INVAL|MFILE|NOMEM|PIPE|BUSY|AGAIN|TIMEDOUT|CONNREFUSED|CONNRESET|CONNABORTED|HOSTUNREACH|NETUNREACH|ADDRINUSE|ADDRNOTAVAIL|AFNOSUPPORT|IO|FBIG|LOOP|NXIO|XDEV|OVERFLOW|NOTEMPTY|OPNOTSUPP|NOSYS|NOTCONN|NOTSOCK|NOTSUP|PROTO|PROTONOSUPPORT|SHUTDOWN|TIME|TXTBSY|WOULDBLOCK|DQUOT)|ERR_[A-Z0-9_]+)\b/;
const ERROR_HEADER = [
  /^(?:Uncaught\s+)?(?:\w*Error|Exception)\b/,
  /^error\s*:/i,
  /^error\b/i,
  ERROR_CODE,
];
const FAIL_HEADER = /^(?:FAIL|FAILED)\b/;

function isErrorHeader(line: string): boolean {
  return ERROR_HEADER.some((pattern) => pattern.test(line));
}

/**
 * One line that says why a step failed, for the batch report: a `validate` `error <path>` line, else an explicit
 * error header (`Error:`, `EACCES`, `TypeError:`, `FAIL ...`), else the last meaningful line. Stack-frame tails,
 * punctuation-only lines such as a closing `}` and error-object property dumps are skipped so a multi-line Vitest or
 * Node crash reports its actual error instead of the last line of the dump.
 */
export function failureLine(step: Pick<StepResult, "tail">): string {
  const lines = step.tail
    .replace(ANSI_ESCAPE, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0 && !PUNCTUATION_ONLY.test(l) && !STACK_FRAME.test(l));

  const validateError = lines.find((l) => l.startsWith("error "));
  if (validateError !== undefined) return validateError.slice(0, 300);

  const content = lines.filter((l) => !ERROR_PROPERTY_DUMP.test(l));
  const header =
    content.find(isErrorHeader) ?? (content.length === 0 ? lines.find(isErrorHeader) : undefined);
  const fail =
    content.find((l) => FAIL_HEADER.test(l)) ?? (content.length === 0 ? lines.find((l) => FAIL_HEADER.test(l)) : undefined);
  const chosen = header ?? fail ?? content.at(-1) ?? lines.at(-1) ?? "no output";
  return chosen.slice(0, 300);
}

export * as TrainChecks from "./checks.ts";
