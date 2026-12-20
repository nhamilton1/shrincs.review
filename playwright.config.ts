import { availableParallelism } from "node:os";
import { defineConfig, devices } from "@playwright/test";

// End-to-end tests run against the static site built from the fixture content tree (tests/fixtures/content)
// with a fixture API snapshot. See scripts/e2e-build.sh.
// E2E_PORT lets parallel worktrees run the suite at once.
const PORT = Number(process.env.E2E_PORT ?? 4329);

export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: true,
  workers: process.env.CI ? Math.max(4, availableParallelism()) : undefined,
  timeout: 30000,
  retries: 0,
  // The list reporter never uses a Git diff. Collecting it fetches the missing
  // PR base and its blobs in every shallow Actions checkout.
  ...(process.env.GITHUB_ACTIONS ? { captureGitInfo: { diff: false } } : {}),
  reporter: [["list"], ["./tests/e2e/shard-reporter.ts"]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    javaScriptEnabled: true,
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    {
      name: "chromium-nojs",
      use: { ...devices["Desktop Chrome"], javaScriptEnabled: false },
      // axe needs page scripts; static text, share-meta, pure CSS overflow/SVG/tap-target checks and server-rendered
      // board/info/derived-state/activity specs carry no JS vs no-JS branch.
      testIgnore: /(a11y|banned-word|share-meta|overflow|shrincs-figs|board-pages|info-pages|shared-fixes|derived-states|activity-list)\.spec\.ts/,
    },
  ],
  webServer: {
    command: `bash scripts/e2e-build.sh && bun scripts/serve-static.ts site/dist-e2e ${PORT}`,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    timeout: 180000,
  },
});
