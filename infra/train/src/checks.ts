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
    { name: "seed-baseline", argv: ["bun", "x", "vitest", "run", "scripts/test/seed.test.ts", "scripts/test/baseline-r1.test.ts", "scripts/test/baseline-r3.test.ts", "scripts/test/baseline-r4.test.ts"] },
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

export const runStep = Effect.fn("TrainChecks.runStep")(function* (
  step: CheckStep,
  cwd: string,
  env: Record<string, string>,
  timeoutMs = 10 * 60_000,
) {
  const start = yield* Clock.currentTimeMillis;
  const runChild = Effect.callback<StepResult>((resume) => {
    const [bin, ...args] = step.argv;
    const child = spawn(bin!, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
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

/**
 * The added paths a failed step blames, each with its reason. `validate` prints `error <path>: [rule] message`; only
 * that path is at fault. The message can name other records (a citation error lists the earlier ones) and warnings
 * name records that are fine: matching the whole output refused 38 good PRs on 2026-12-15. Other steps have no such
 * format, so there a path counts when the output contains it.
 */
export function failingRecordPaths(step: Pick<StepResult, "name" | "tail">, added: Iterable<string>): Map<string, string> {
  const out = new Map<string, string>();
  const paths = new Set(added);
  if (step.name === "validate") {
    for (const [, path, message] of step.tail.matchAll(ERROR_LINE)) {
      if (paths.has(path!) && !out.has(path!)) out.set(path!, message!.slice(0, 300));
    }
  } else {
    for (const p of paths) if (step.tail.includes(p)) out.set(p, `named in the ${step.name} output`);
  }
  return out;
}

/** One line that says why a step failed, for the batch report: its first error line, else its last line of output. */
export function failureLine(step: Pick<StepResult, "tail">): string {
  const lines = step.tail.split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines.find((l) => l.startsWith("error ")) ?? lines.at(-1) ?? "no output").slice(0, 300);
}

export * as TrainChecks from "./checks.ts";
