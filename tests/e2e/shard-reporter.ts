import type { FullConfig, Reporter, Suite, TestCase, TestRun } from "@playwright/test/reporter";

// Worker-ms from Actions run 50624431653, excluding the outliers below.
// These are hints, not a manifest: new files and tests always participate.
const chromium: Record<string, number> = {
  "banned-word": 100, "board-pages": 520, "derived-states": 280, graph: 1000,
  home: 420, "info-pages": 410, overflow: 1000, "share-meta": 60,
  "shared-fixes": 230, shell: 550, shrincs: 800, site: 460, steps: 1450, "work-pages": 430,
};
const nojs: Record<string, number> = {
  "atlas-pages": 420, home: 360, shell: 340, shrincs: 850, site: 540, "work-pages": 420,
};

// Reserve extra capacity for the two 16s axe scans and the three CPU-heavy
// fixture builds (including the column-cap beforeAll). Don't co-schedule them.
const slowChromium: [RegExp, number][] = [
  [/^a11y (dark|light): no axe violations/, 45000],
  [/^(a column with more tasks|older activity pages|renders merged web\/dossiers)/, 26000],
  [/^\/activity\/ at 390px passes the accessibility scan/, 12000],
  [/^a11y dark & light batch 1\//, 11000],
  [/^a11y dark & light batch/, 7200],
  [/^(how the swarm works|phone, 390x844: five 44px controls)/, 10000],
  [/^(graph accessibility|every route: at most one)/, 8500],
  [/^(every stepped figure|with a menu open|all atlas text pages|menus open and close)/, 7000],
  [/^no console errors and no blocked resources/, 5100],
  [/^atlas and multi-filter views/, 8000],
  [/^(a failed copy|the live refresh fails quietly|Pause toggles)/, 2900],
];

function estimateTestMs(test: TestCase, file: string, js: boolean) {
  if (js) {
    const slow = slowChromium.find(([title]) => title.test(test.title));
    if (slow) return slow[1];
  } else if (test.title.startsWith("every route: at most one")) return 4900;
  if (/^routes render with one h1/.test(test.title)) return js ? 1800 : 2800;
  if (/^(timestamps are time elements|on a phone a link outside prose|old-theme leftovers|no leftovers of the old theme|sentence case and readable sizes)/.test(test.title)) return 2500;
  return js ? chromium[file] ?? 600 : nojs[file] ?? 250;
}

type Entry = TestCase | Suite;

// Split fully parallel files at top-level test boundaries. Keep describe blocks
// (including hooks) intact and batch short neighbours to limit worker imports.
function fileBatches(file: Suite, testRun: TestRun, costs: Map<Entry, number>) {
  const name = file.title.replace(/\.spec\.ts$/, "");
  const js = file.project()?.name !== "chromium-nojs";
  for (const test of file.allTests()) costs.set(test, estimateTestMs(test, name, js));
  const batches: { entries: Entry[]; ms: number }[] = [];
  for (const entry of testRun.mode(file) === "parallel" ? file.entries() : [file]) {
    const tests = entry.type === "test" ? [entry] : entry.allTests();
    const ms = tests.reduce((sum, test) => sum + costs.get(test)!, 0);
    const last = batches.at(-1);
    if (last && last.ms + ms <= 3000) {
      last.entries.push(entry);
      last.ms += ms;
    } else batches.push({ entries: [entry], ms });
  }
  return batches;
}

// Playwright 1.65 schedules parallel groups in suite.entries() order. Prioritize
// the slowest remaining child at each level; --shuffle would override this.
function longTestsFirst(suite: Suite, testRun: TestRun, costs: Map<Entry, number>) {
  if (testRun.mode(suite) !== "parallel") return;
  for (const child of suite.suites) {
    longTestsFirst(child, testRun, costs);
    costs.set(child, Math.max(...child.allTests().map((test) => costs.get(test)!)));
  }
  suite.entries().sort((a, b) => costs.get(b)! - costs.get(a)!);
}

/** Balance --shard by work, keeping each runner on one project to reuse browser workers. */
export default class ShardReporter implements Reporter {
  async preprocess({ config, suite, testRun }: { config: FullConfig; suite: Suite; testRun: TestRun }) {
    const shard = config.shard;
    if (!shard || !suite.suites.length || shard.total < suite.suites.length) return;

    const costs = new Map<Entry, number>();
    const projects = suite.suites.map((project) => {
      const batches = project.suites.flatMap((file) => fileBatches(file, testRun, costs));
      return { project, batches, ms: batches.reduce((sum, batch) => sum + batch.ms, 0), count: 1 };
    });
    // Give the next runner to the project with the most work per runner.
    for (let i = projects.length; i < shard.total; i++) {
      const busiest = projects.reduce((a, b) => a.ms / a.count >= b.ms / b.count ? a : b);
      busiest.count++;
    }

    // Leave narrow CLI selections to native test-level sharding.
    if (projects.some(({ batches, count }) => batches.length < count)) return;
    testRun.skipSharding();
    let first = 1;
    for (const { project, batches, count } of projects) {
      // Longest batches first, each to the lightest shard.
      const runners = Array.from({ length: count }, (_, i) => ({ id: first + i, ms: 0 }));
      for (const { entries, ms } of batches.sort((a, b) => b.ms - a.ms)) {
        const runner = runners.reduce((a, b) => a.ms <= b.ms ? a : b);
        runner.ms += ms;
        if (runner.id !== shard.current) for (const entry of entries) testRun.exclude(entry);
      }
      longTestsFirst(project, testRun, costs);
      first += count;
    }
  }

  printsToStdio() {
    return false;
  }
}
