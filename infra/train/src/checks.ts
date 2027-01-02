// The checks a record-only merge group runs today (ci.yml `queue-build` + `queue-test` with records=true), run once per
// batch on the combined tree (ADR 5098). Executed by the checker (no network): the daemon fetched the implementer
// context index and installed node_modules beforehand.
import { spawn } from "node:child_process";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { GRAPH_PATH, type Scope, TASK_PATH } from "./scope.ts";

export const StepName = Schema.Literals(["validate", "seed-baseline"]);
export type StepName = typeof StepName.Type;

export interface CheckStep {
  readonly name: StepName;
  readonly argv: readonly string[];
}

/** Whether a check run includes the `seed-baseline` step. The daemon decides (`seedBaselineMode`); the default is `run`. */
export const SeedMode = Schema.Literals(["run", "skip"]);
export type SeedMode = typeof SeedMode.Type;

/**
 * ci.yml's commands. `contextFile` null = the index was unavailable (ci.yml then checks shape only). `--quiet-flags`
 * only leaves the warnings out of the output (about 1 MB on main); errors and the exit code are the same.
 */
export function recordGroupSteps(contextFile: string | null, seed: SeedMode = "run"): ReadonlyArray<CheckStep> {
  const validate: CheckStep = {
    name: "validate",
    argv: ["bun", "run", "validate", "--quiet-flags", ...(contextFile ? [`--implementer-context=${contextFile}`] : [])],
  };
  if (seed === "skip") return [validate];
  return [
    validate,
    // `bun x` is `bunx` (ci.yml's command); the release ships bin/bun only, not the bunx alias.
    // `--configLoader native` avoids Vite writing `vitest.config.ts.timestamp-*.mjs` into the read-only batch worktree
    // (`ReadOnlyPaths=/var/lib/shrincs-train/work` in shrincs-train-checker.service).
    { name: "seed-baseline", argv: ["bun", "x", "vitest", "run", "--configLoader", "native", "scripts/test/seed.test.ts", "scripts/test/baseline-r1.test.ts", "scripts/test/baseline-r3.test.ts", "scripts/test/baseline-r4.test.ts"] },
  ];
}

/** How many commits `seed-baseline` is remembered to pass on: covers rebuild rounds and the cycles after a failed one. */
export const SEED_OK_COMMITS = 32;

/**
 * Whether a batch can skip `seed-baseline` (about 70 s of a ~105 s warm check run on the train host).
 *
 * The four suites read baseline pins, platform files, `tasks/` and graph-type nodes (`graph/`, `explainer/`,
 * `proofs/`, `crosstest/`). Of the other record trees they only collect file names into a set that is used in
 * positive `has()` checks (`scripts/test/seed.test.ts` `nodeIds`). A record batch only adds regular files
 * (`scope.records`), so when it adds no task and no graph-type node, the outcome equals the outcome on its base. The
 * step is then skipped if it already passed on that base commit (`seedOkCommits`). The first run after a restart, a
 * maintainer commit or a non-fast-forward replay has no match and runs the suites in full.
 */
export function seedBaselineMode(
  batch: { readonly base: string; readonly scope: Scope; readonly entries: ReadonlyArray<{ readonly paths: ReadonlyArray<string> }> },
  seedOkCommits: ReadonlyArray<string>,
): SeedMode {
  if (!seedOkCommits.includes(batch.base)) return "run";
  if (!batch.scope.records || batch.scope.graph) return "run";
  const touchesSeed = batch.entries.some((e) => e.paths.some((p) => TASK_PATH.test(p) || GRAPH_PATH.test(p)));
  return touchesSeed ? "run" : "skip";
}

/**
 * The commits `seed-baseline` is known to pass on after a check run of `tip` in `mode`, newest first: `tip` is added
 * when the suites ran and passed, or were skipped (their outcome on `tip` is the base's, which passed).
 */
export function nextSeedOkCommits(
  current: ReadonlyArray<string>,
  tip: string,
  mode: SeedMode,
  outcome: CheckOutcome,
): ReadonlyArray<string> {
  const passed = mode === "skip" || outcome.steps.find((s) => s.name === "seed-baseline")?.ok === true;
  if (!passed) return current;
  return [tip, ...current.filter((c) => c !== tip)].slice(0, SEED_OK_COMMITS);
}

export const StepResult = Schema.Struct({
  name: StepName,
  ok: Schema.Boolean,
  code: Schema.Number,
  ms: Schema.Number,
  /** The last 512 KiB of combined output (the last 4 KiB on a timeout): the failing record IDs are read from here. */
  tail: Schema.String,
  /**
   * Set only when the step was killed at its time limit. A timeout proves nothing about the tree: the train never
   * blames, drops or bisects on it and never latches the base as broken (2027-01-01: a 10-minute `validate` timeout on
   * a healthy `main` stopped all merges for 12 hours). Optional so an older checker's answer still decodes.
   */
  timedOut: Schema.optionalKey(Schema.Boolean),
});
export interface StepResult extends Schema.Schema.Type<typeof StepResult> {}

export const CheckOutcome = Schema.Struct({
  ok: Schema.Boolean,
  steps: Schema.Array(StepResult),
});
export interface CheckOutcome extends Schema.Schema.Type<typeof CheckOutcome> {}

// One validate error is about 400 bytes and a batch of 300 can have one per PR.
const TAIL = 512 * 1024;
/** Output kept from a step that timed out: enough to see where it was, small enough for a log line. */
export const TIMEOUT_TAIL_BYTES = 4 * 1024;

/** The last `maxBytes` UTF-8 bytes of `text`, never splitting a multi-byte character. */
export function tailUtf8(text: string, maxBytes = TIMEOUT_TAIL_BYTES): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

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

/**
 * Time budget for one check run on the merge-train host, all steps together (default 25 minutes; the checker's
 * `CHECK_STEP_TIMEOUT_MS` overrides it). Raised from 10 minutes on 2027-01-01 after corpus growth past 411k records
 * pushed full cold-cache `validate` runs past 600 s on the 2-vCPU m9g.large host. A whole-run budget, not a per-step
 * one, so `validate` + `seed-baseline` always answer inside the daemon's 30-minute `DEFAULT_CHECKER_TIMEOUT_MS`.
 */
export const DEFAULT_STEP_TIMEOUT_MS = 25 * 60_000;

export const runStep = Effect.fn("TrainChecks.runStep")(function* (
  step: CheckStep,
  cwd: string,
  env: Record<string, string>,
  timeoutMs = DEFAULT_STEP_TIMEOUT_MS,
) {
  const start = yield* Clock.currentTimeMillis;
  const childEnv = sanitizeCheckEnv(env);
  // Outside the callback so a timeout, which interrupts the callback, still sees what the step printed.
  let out = "";
  const runChild = Effect.callback<StepResult>((resume) => {
    const [bin, ...args] = step.argv;
    const child = spawn(bin!, args, { cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
  return {
    name: step.name,
    ok: false,
    code: -1,
    ms: now - start,
    tail: out ? tailUtf8(out) : "step timed out",
    timedOut: true,
  } satisfies StepResult;
});

/**
 * Runs `steps` one after another within `budgetMs` for the whole run: each step gets what the earlier ones left, so
 * the checker always answers before the daemon's 30-minute checker timeout (`DEFAULT_CHECKER_TIMEOUT_MS`) drops the
 * structured result. A step that times out ends the run, since the outcome is already inconclusive. A step that fails
 * for real does not: later steps still run and report their own failures.
 */
export const runStepsInOrder = Effect.fn("TrainChecks.runStepsInOrder")(function* (
  steps: ReadonlyArray<CheckStep>,
  cwd: string,
  env: Record<string, string>,
  budgetMs = DEFAULT_STEP_TIMEOUT_MS,
) {
  const start = yield* Clock.currentTimeMillis;
  const out: StepResult[] = [];
  for (const s of steps) {
    const left = budgetMs - ((yield* Clock.currentTimeMillis) - start);
    if (left <= 0) {
      out.push({ name: s.name, ok: false, code: -1, ms: 0, tail: "step not started: check time budget used up", timedOut: true });
      break;
    }
    const r = yield* runStep(s, cwd, env, left);
    out.push(r);
    if (r.timedOut === true) break;
  }
  return out;
});

/**
 * The step that makes a failed run inconclusive: one that timed out, when no other step failed for real. A real
 * failure wins, so it can still name a file or latch a broken base. An older checker marks a timeout only by
 * `code: -1` and the tail "step timed out" (no `timedOut` flag); that counts too, so a mixed-release host cannot
 * latch a healthy base again.
 */
export function timedOutStep(steps: ReadonlyArray<StepResult>): StepResult | undefined {
  const isTimeout = (s: StepResult) => s.timedOut === true || (s.code === -1 && s.tail === "step timed out");
  if (steps.some((s) => !s.ok && !isTimeout(s))) return undefined;
  return steps.find(isTimeout);
}

/**
 * Runs the record-group steps sequentially so `validate` and `seed-baseline` (Vitest) do not contend for peak memory
 * and the 2 vCPUs inside `shrincs-train-checker.service`'s `MemoryMax=5500M` cgroup on the 8 GiB merge-train host.
 */
export const runRecordGroupChecks = Effect.fn("TrainChecks.runRecordGroupChecks")(function* (
  cwd: string,
  env: Record<string, string>,
  contextFile: string | null,
  stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  seed: SeedMode = "run",
) {
  const steps = yield* runStepsInOrder(recordGroupSteps(contextFile, seed), cwd, env, stepTimeoutMs);
  return { ok: steps.every((s) => s.ok), steps } satisfies CheckOutcome;
});

const ERROR_LINE = /^error ([^\s:]+): (.*)$/gm;
const RECORD_ID_IN_PATH = /(?:^|\/)((?:GRV|FND|LEAD|REV|COV)-\d+)(?:\/|\.md$)/;
const FOLLOW_UP_DUP_ID = /\[follow-up\.duplicate\].*\bduplicates\s+(?:LEAD-auto-)?((?:GRV|FND|LEAD|REV|COV)-\d+)/;
const FOLLOW_UP_PROMOTED_TWICE_ID = /\[follow-up\.promoted-twice\].*\balready promoted by\s+((?:GRV|FND|LEAD|REV|COV)-\d+)/;
/** The IDs after "prior swarm records". The message has more brackets later ("type cites or refines"). */
export const PRIOR_WORK_CITED_IDS = /\[prior-work\.citation-required\].*? prior swarm records \(([^)]+)\)/;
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
export function failingRecordPaths(
  step: Pick<StepResult, "name" | "tail" | "timedOut">,
  added: Iterable<string>,
): Map<string, string> {
  const out = new Map<string, string>();
  // A killed step's partial output blames nobody.
  if (step.timedOut === true) return out;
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
