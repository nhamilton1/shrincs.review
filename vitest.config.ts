import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

const ALL_INCLUDES = [
  "checker/test/**/*.test.ts",
  "api/test/**/*.test.ts",
  "site/test/**/*.test.ts",
  "scripts/test/**/*.test.ts",
  "infra/lambdas/test/**/*.test.ts",
  "infra/tests/**/*.test.ts",
  "infra/train/test/**/*.test.ts",
];

// Suites that mock modules, stub globals, or mutate process.env run in their own isolated worker context.
const ISOLATED_SUITES = [
  "api/test/hono-golden.test.ts",
  "api/test/http-diagnostics.test.ts",
  "api/test/github.test.ts",
  "infra/lambdas/test/hygiene-file-reads.test.ts",
  "site/test/prizes.test.ts",
  "scripts/test/real-repo-cache.test.ts",
  "scripts/test/upstream-drift.test.ts",
];

// Suites that call `makeEnv({ root: REAL_ROOT })` run sequentially in a single worker so the parsed real-repo
// snapshot is loaded once instead of duplicated across every Vitest worker heap.
const REAL_REPO_SUITES = [
  "api/test/directed-questions.test.ts",
  "api/test/knowledge-web-api.test.ts",
  "api/test/launch-policy.test.ts",
  "api/test/mcp.test.ts",
  "api/test/real-repo.test.ts",
];

function resolveMaxWorkers(): number {
  const override = Number(process.env.SHRINCS_VITEST_MAX_WORKERS);
  if (Number.isInteger(override) && override > 0) return override;
  return process.env.CI
    ? Math.min(8, Math.max(4, availableParallelism()))
    : Math.min(2, availableParallelism());
}

// Keep V8 worker heaps compact so forked workers run incremental GC instead of growing toward Node's 4 GB default.
const STANDARD_WORKER_EXEC_ARGV = ["--max-old-space-size=512", "--max-semi-space-size=8"];
const REAL_REPO_WORKER_EXEC_ARGV = [
  process.env.SHRINCS_FULL_REAL_REPO_TESTS === "1" ? "--max-old-space-size=2048" : "--max-old-space-size=512",
  "--max-semi-space-size=8",
];

export default defineConfig({
  test: {
    globalSetup: ["scripts/test/vitest-global-setup.ts"],
    maxWorkers: resolveMaxWorkers(),
    testTimeout: 120_000,
    projects: [
      {
        extends: true,
        test: {
          name: "fast",
          pool: "forks",
          isolate: false,
          execArgv: STANDARD_WORKER_EXEC_ARGV,
          include: ALL_INCLUDES,
          exclude: [...ISOLATED_SUITES, ...REAL_REPO_SUITES],
        },
      },
      {
        extends: true,
        test: {
          name: "isolated",
          pool: "forks",
          isolate: true,
          execArgv: STANDARD_WORKER_EXEC_ARGV,
          include: ISOLATED_SUITES,
        },
      },
      {
        extends: true,
        test: {
          name: "real-repo",
          pool: "forks",
          isolate: false,
          maxWorkers: 1,
          fileParallelism: false,
          execArgv: REAL_REPO_WORKER_EXEC_ARGV,
          sequence: { groupOrder: 1 },
          globalSetup: ["scripts/test/vitest-real-repo-setup.ts"],
          include: REAL_REPO_SUITES,
        },
      },
    ],
  },
});
