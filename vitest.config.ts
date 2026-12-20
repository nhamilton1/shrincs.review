import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

const ALL_INCLUDES = [
  "checker/test/**/*.test.ts",
  "site/test/**/*.test.ts",
  "scripts/test/**/*.test.ts",
  "infra/lambdas/test/**/*.test.ts",
  "infra/tests/**/*.test.ts",
  "infra/train/test/**/*.test.ts",
  "infra/mirror-worker/test/**/*.test.ts",
  "infra/mirror-patcher/test/**/*.test.ts",
];

// Suites that mock modules, stub globals or mutate process.env run in their own isolated worker context, after `fast`.
const ISOLATED_SUITES = [
  "infra/lambdas/test/hygiene-file-reads.test.ts",
  "site/test/prizes.test.ts",
  "site/test/graph-data.test.ts",
  "site/test/results-txt.test.ts",
  "scripts/test/upstream-drift.test.ts",
];

// These suites inspect live records or run git grep over the entire checkout. Keep them
// on a full tree even when CI uses sparse checkout for the fixture-based tests.
const LIVE_SUITES = [
  "checker/test/task-pin-data-cleanout.test.ts",
  "scripts/test/site-snapshot-fallback.test.ts",
  "scripts/test/seed.test.ts",
  "scripts/test/baseline-r1.test.ts",
  "scripts/test/baseline-r3.test.ts",
  "scripts/test/baseline-r4.test.ts",
  "scripts/test/neutral-project.test.ts",
  "site/test/reading-notes.test.ts",
  "site/test/report-example.test.ts",
];

// These subprocess-heavy integration suites dominate ordinary file-count shards.
const PROCESS_SUITES = ["infra/tests/runner-bake.test.ts", "infra/train/test/train.test.ts"];
const INTEGRATION_SUITES = ["infra/lambdas/test/hygiene-main.test.ts", "infra/tests/phase4.test.ts"];

function resolveMaxWorkers(): number {
  const override = Number(process.env.SHRINCS_VITEST_MAX_WORKERS);
  if (Number.isInteger(override) && override > 0) return override;
  return process.env.CI
    ? Math.min(8, Math.max(4, availableParallelism()))
    : 1;
}

const IS_BUN = Boolean(process.versions.bun);
const VITEST_CACHE_DIR = process.env.SHRINCS_VITEST_CACHE_DIR?.trim() || undefined;
const VITEST_FS_MODULE_CACHE_PATH =
  process.env.VITEST_FS_MODULE_CACHE_PATH?.trim() ||
  (VITEST_CACHE_DIR ? `${VITEST_CACHE_DIR}/fs-module-cache` : undefined);

// Keep forked worker heaps tightly bounded so V8 runs incremental GC instead of hoarding hundreds of MB
// of dead objects across `isolate: false` suites. Distinct `groupOrder` values prevent projects from overlapping.
const WORKER_EXEC_ARGV = IS_BUN
  ? ["--smol"]
  : ["--max-old-space-size=512", "--max-semi-space-size=8"];

export default defineConfig({
  ...(VITEST_CACHE_DIR ? { cacheDir: VITEST_CACHE_DIR } : {}),
  test: {
    ...(VITEST_FS_MODULE_CACHE_PATH ? { fsModuleCachePath: VITEST_FS_MODULE_CACHE_PATH } : {}),
    maxWorkers: resolveMaxWorkers(),
    testTimeout: 120_000,
    projects: [
      {
        extends: true,
        test: {
          name: "fast",
          pool: "forks",
          isolate: false,
          sequence: { groupOrder: 0 },
          execArgv: WORKER_EXEC_ARGV,
          include: ALL_INCLUDES,
          exclude: [...ISOLATED_SUITES, ...LIVE_SUITES, ...PROCESS_SUITES, ...INTEGRATION_SUITES],
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          pool: "forks",
          isolate: false,
          sequence: { groupOrder: 0 },
          execArgv: WORKER_EXEC_ARGV,
          include: INTEGRATION_SUITES,
        },
      },
      {
        extends: true,
        test: {
          name: "process",
          pool: "forks",
          isolate: false,
          sequence: { groupOrder: 0 },
          execArgv: WORKER_EXEC_ARGV,
          include: PROCESS_SUITES,
        },
      },
      {
        extends: true,
        test: {
          name: "live",
          pool: "forks",
          isolate: false,
          sequence: { groupOrder: 0 },
          execArgv: WORKER_EXEC_ARGV,
          include: LIVE_SUITES,
        },
      },
      {
        extends: true,
        test: {
          name: "isolated",
          pool: "forks",
          isolate: true,
          sequence: { groupOrder: 1 },
          execArgv: WORKER_EXEC_ARGV,
          include: ISOLATED_SUITES,
        },
      },
    ],
  },
});
