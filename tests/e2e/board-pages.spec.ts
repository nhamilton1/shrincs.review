import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { expect, test, type Page } from "@playwright/test";

const SITE_ROOT = resolve("site");
const ASTRO_BIN = join(SITE_ROOT, "node_modules", ".bin", "astro");
const SITE_COPY_ENTRIES = ["astro.config.mjs", "package.json", "tsconfig.json", "brand", "public", "reading-notes", "src"];

/**
 * Run a one-off fixture Astro build inside an isolated temporary site directory so concurrent Playwright workers
 * (fullyParallel: true across 16+ vCPUs) never race on site/.astro, .astro-cache, or .vite-cache.
 */
function buildIsolatedFixtureSite(workDir: string, outDir: string, extraEnv: NodeJS.ProcessEnv): void {
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  try {
    for (const entry of SITE_COPY_ENTRIES) {
      const src = join(SITE_ROOT, entry);
      if (existsSync(src)) cpSync(src, join(workDir, entry), { recursive: true });
    }
    symlinkSync(join(SITE_ROOT, "node_modules"), join(workDir, "node_modules"), "dir");
    execFileSync("node", [ASTRO_BIN, "build", "--outDir", outDir], {
      cwd: workDir,
      env: {
        ...process.env,
        CONTENT_ROOT: resolve("tests/fixtures/content"),
        API_SNAPSHOT: resolve("tests/fixtures/api-snapshot.json"),
        ...extraEnv,
      },
      stdio: "pipe",
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

// The Board and Leaderboard sections (owner amendment 6; UX audit; KICKOFF19 sections 1, 2, 4 and 5):
// /board/ with its facet pages, /activity/, /leaderboards/ with its per-board pages, /people/ and a person's page.
// Runs against the fixture build (scripts/e2e-build.sh). The fixture has five tasks: two open, one full, one paused,
// one retired; four task states are empty.

const TASK_STATES = ["proposed", "open", "full", "awaiting-outcome", "done", "stale-baseline", "paused", "retired"];
const FILLED = ["open", "full", "paused", "retired"];
const EMPTY = ["proposed", "awaiting-outcome", "done", "stale-baseline"];
/** One route per page family in these two sections. */
const FAMILIES = ["/board/", "/board/state/open/", "/board/kind/area-review/", "/activity/", "/activity/findings/", "/leaderboards/", "/prizes/", "/leaderboards/rising/7d/",
  "/leaderboards/velocity/all/", "/leaderboards/reviews/30d/", "/leaderboards/reviewers/all/", "/people/", "/people/dave-fixture/", "/people/alice-fixture/"];

const headers = (page: Page, table: string) => page.locator(`${table} thead th`).allTextContents();

test.describe("task board", () => {
  test("one column per task state; a state with tasks is a column of cards: id in mono, title, one line of metadata", async ({ page }) => {
    await page.goto("/board/");
    await expect(page.locator("h1")).toHaveText("Task board");
    expect(await page.locator("[data-column]").evaluateAll((els) => els.map((e) => e.getAttribute("data-column")).sort())).toEqual([...TASK_STATES].sort());
    const columns = page.locator("[data-board] > [data-column]");
    expect(await columns.evaluateAll((els) => els.map((e) => e.getAttribute("data-column")))).toEqual(FILLED);
    for (const state of FILLED) {
      const col = page.locator(`[data-board] > [data-column='${state}']`);
      await expect(col.locator("h3")).toHaveCount(1);
      const total = Number(await col.locator("[data-column-total]").innerText());
      await expect(col.locator("[data-task]")).toHaveCount(total);
    }
    const card = page.locator("[data-task='TASK-000001']");
    const id = card.locator("a[href='/node/TASK-000001/']");
    await expect(id).toHaveText("TASK-000001");
    expect(await id.evaluate((el) => getComputedStyle(el).fontFamily)).toContain("IBM Plex Mono");
    await expect(card.locator(".bd-card-title")).toHaveText("Review the state-management section for reuse hazards");
    await expect(card.locator(".bd-card-meta")).toHaveCount(1);
    await expect(card.locator(".bd-card-meta")).toHaveText("area-review · cryptography · min T1 · held by bob-fixture");
    await expect(card).toContainText("1 of 3 slots leased");
    await expect(page.locator("[data-task='TASK-000002']")).toContainText("0 of 1 slot leased");
    // Three lines a card: id with slots, title, metadata. No meter, no nested boxes.
    expect(await card.evaluate((el) => [...el.children].map((c) => c.tagName))).toEqual(["P", "P", "P"]);
    await expect(page.locator("[data-board] meter")).toHaveCount(0);
  });

  test("a column shows at most 20 cards; under the cap there is no 'Show all' link", async ({ page }) => {
    await page.goto("/board/");
    await expect(page.locator("[data-board]")).toHaveAttribute("data-cap", "20");
    for (const n of await page.locator("[data-board] > [data-column]").evaluateAll((els) => els.map((e) => e.querySelectorAll("[data-task]").length))) expect(n).toBeLessThanOrEqual(20);
    await expect(page.locator("[data-show-all]")).toHaveCount(0);
  });

  test("an empty column renders its stub: one line under the board, no cards", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/board/");
    const stubs = page.locator("[data-empty-columns] [data-column][data-empty]");
    expect(await stubs.evaluateAll((els) => els.map((e) => e.getAttribute("data-column")))).toEqual(EMPTY);
    const proposed = page.locator("[data-column='proposed']");
    await expect(proposed).toHaveCount(1);
    await expect(proposed).toHaveText(/^Proposed\s*0$/);
    await expect(proposed.locator("[data-task]")).toHaveCount(0);
    // All four stubs share one line, far shorter than a column.
    const box = (await page.locator("[data-empty-columns]").boundingBox())!;
    expect(box.height).toBeLessThanOrEqual(48);
    expect(new Set(await stubs.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)))).size).toBe(1);
    const open = (await page.locator("[data-board] > [data-column='open']").boundingBox())!;
    expect(open.height).toBeGreaterThan(box.height * 3);
  });

  test("the board uses the 1360px content width at 1440px and stacks to one column at 390px", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/board/");
    const cols = await page.locator("[data-board] > [data-column]").evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: Math.round(r.top) }; }));
    expect(new Set(cols.map((c) => c.top)).size).toBe(1);
    expect(Math.min(...cols.map((c) => c.left))).toBe(40);
    expect(Math.max(...cols.map((c) => c.right))).toBe(1400);
    await page.setViewportSize({ width: 390, height: 844 });
    const phone = await page.locator("[data-board] > [data-column]").evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right }; }));
    for (const c of phone) expect(c).toEqual({ left: 20, right: 370 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });

  test("the filter is folded and holds plain links to every kind, track and state page", async ({ page }) => {
    await page.goto("/board/");
    const filter = page.locator("details[data-board-filter]");
    await expect(filter).toHaveCount(1);
    expect(await filter.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
    await expect(filter.locator("a[href='/board/kind/area-review/']")).toHaveCount(1);
    await expect(filter.locator("a[href='/board/track/engineering/']")).toHaveCount(1);
    for (const state of TASK_STATES) await expect(filter.locator(`a[href='/board/state/${state}/']`)).toHaveCount(1);
    await expect(page.locator("main [aria-current='page']")).toHaveCount(0);
  });

  test("/board/ has the recent-activity section: the latest 10 events and 'All activity' to /activity/", async ({ page }) => {
    await page.goto("/board/");
    const section = page.locator("section[data-recent-activity]");
    await expect(section.locator("h2")).toHaveText("Recent activity");
    const rows = section.locator("tbody tr[data-activity]");
    await expect(rows).toHaveCount(10);
    const times = await rows.locator("time").evaluateAll((els) => els.map((e) => e.getAttribute("datetime") ?? ""));
    expect(times).toHaveLength(10);
    expect([...times].sort().reverse()).toEqual(times);
    const all = section.locator("a[href='/activity/']");
    await expect(all).toHaveText("All activity →");
    // The section comes after the board, and the full log holds more than the ten shown here.
    expect(await page.evaluate(() => !!(document.querySelector("[data-board]")!.compareDocumentPosition(document.querySelector("[data-recent-activity]")!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    await all.click();
    await expect(page).toHaveURL(/\/activity\/$/);
    expect(await page.locator("tbody tr[data-activity]").count()).toBeGreaterThan(10);
  });
});

test.describe("column cap", () => {
  // The fixture tree has too few tasks to reach the cap of 20, so this builds the fixture site a second time with
  // BOARD_COLUMN_CAP=1 (site/src/lib/board.ts) and reads the board it produced. One build, in the chromium project.
  let html = "";
  test.beforeAll(({ browserName }, testInfo) => {
    if (testInfo.project.name !== "chromium" || browserName !== "chromium") return;
    test.setTimeout(240_000);
    const out = testInfo.outputPath("dist-cap");
    buildIsolatedFixtureSite(testInfo.outputPath("site-cap"), out, { BOARD_COLUMN_CAP: "1" });
    html = readFileSync(join(out, "board", "index.html"), "utf8");
  });

  test("a column with more tasks than the cap shows the first ones and 'Show all N' to its state page", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "the capped build is made once, in the chromium project");
    await page.setContent(html);
    await expect(page.locator("[data-board]")).toHaveAttribute("data-cap", "1");
    const open = page.locator("[data-board] > [data-column='open']");
    await expect(open.locator("[data-column-total]")).toHaveText("2");
    await expect(open.locator("[data-task]")).toHaveCount(1);
    await expect(open.locator("[data-task]")).toHaveAttribute("data-task", "TASK-000001");
    const more = open.locator("a[data-show-all='open']");
    await expect(more).toHaveText("Show all 2 →");
    await expect(more).toHaveAttribute("href", "/board/state/open/");
    // A column at the cap shows all of its tasks and no link.
    const full = page.locator("[data-board] > [data-column='full']");
    await expect(full.locator("[data-task]")).toHaveCount(1);
    await expect(full.locator("[data-show-all]")).toHaveCount(0);
    await expect(page.locator("[data-show-all]")).toHaveCount(1);
  });
});

test.describe("board facet pages", () => {
  test("the state page a capped column links to is a compact table of every task in that state", async ({ page }) => {
    const res = await page.goto("/board/state/open/");
    expect(res?.status()).toBe(200);
    await expect(page.locator("h1")).toHaveText("Tasks in state open");
    await expect(page.locator("[data-back-link]")).toHaveText("← Board");
    await expect(page.locator("table[data-board-table]")).toHaveCount(1);
    expect(await headers(page, "table[data-board-table]")).toEqual(["Task", "Title", "Kind", "Track", "Min tier", "Slots", "Held by", "Created"]);
    const rows = page.locator("table[data-board-table] tbody tr");
    expect(await rows.evaluateAll((els) => els.map((e) => e.getAttribute("data-task")))).toEqual(["TASK-000001", "TASK-000002"]);
    await expect(rows.first().locator("td").first().locator("a[href='/node/TASK-000001/']")).toHaveText("TASK-000001");
    await expect(rows.first()).toContainText("1 of 3 slots leased");
    await expect(rows.first().locator("a[data-person]")).toHaveText("bob-fixture");
    await expect(rows.nth(1)).toContainText("Nobody");
    await expect(rows.first().locator("time")).toHaveAttribute("datetime", "2026-12-01");
    await expect(page.locator("[data-board-count]")).toHaveText("2 tasks · 1 of 4 slots leased");
    // A table, not cards.
    await expect(page.locator("[data-board], [data-column], .bd-card")).toHaveCount(0);
  });

  test("kind and track pages are tables too, each without the column every row shares", async ({ page }) => {
    await page.goto("/board/kind/area-review/");
    await expect(page.locator("h1")).toHaveText("Tasks of kind area-review");
    expect(await headers(page, "table[data-board-table]")).toEqual(["Task", "Title", "State", "Track", "Min tier", "Slots", "Held by", "Created"]);
    await expect(page.locator("table[data-board-table] tbody tr")).toHaveCount(1);
    await expect(page.locator("table[data-board-table] [data-state='open']")).toHaveCount(1);
    await expect(page.locator("[data-board-count]")).toHaveText("1 task · 1 of 3 slots leased");
    await expect(page.locator("[data-board], .bd-card")).toHaveCount(0);

    await page.goto("/board/track/engineering/");
    await expect(page.locator("h1")).toHaveText("Tasks on track engineering");
    expect(await headers(page, "table[data-board-table]")).toEqual(["Task", "Title", "State", "Kind", "Min tier", "Slots", "Held by", "Created"]);
    await expect(page.locator("[data-board], .bd-card")).toHaveCount(0);
  });

  test("an empty facet says what is empty in one line", async ({ page }) => {
    for (const [route, line] of [["/board/kind/triage/", "No tasks of kind triage."], ["/board/state/done/", "No tasks in state done."]] as const) {
      const res = await page.goto(route);
      expect(res?.status()).toBe(200);
      await expect(page.locator("[data-board-empty]")).toHaveText(line);
      await expect(page.locator("main table")).toHaveCount(0);
      await expect(page.locator("[data-board-count]")).toHaveText("0 tasks");
    }
  });
});

test.describe("activity", () => {
  test("the fixture activity fits on one page with a single chosen filter", async ({ page }) => {
    await page.goto("/activity/");
    await expect(page.locator("[data-back-link]")).toHaveText("← Board");
    expect(await headers(page, "table[data-activity-table]")).toEqual(["Time", "Actor", "Action", "Object", "Detail"]);
    const count = Number((await page.locator("[data-activity-count]").innerText()).match(/^(\d+) events?$/)?.[1]);
    await expect(page.locator("tbody tr[data-activity]")).toHaveCount(count);
    await expect(page.locator("#activity-pages")).toHaveCount(0);
    const filter = page.locator("[data-activity-filter]");
    await expect(filter.locator("a[aria-current]")).toHaveCount(1);
    await expect(filter.locator("a[aria-current='true']")).toHaveText("Everything");
    await filter.getByRole("link", { name: "Findings", exact: true }).click();
    await expect(page).toHaveURL(/\/activity\/findings\/$/);
    await expect(page.locator("h1")).toHaveText("Activity: Findings");
    await expect(page.locator("[data-activity-filter] a[aria-current='true']")).toHaveText("Findings");
    for (const id of await page.locator("tbody tr[data-activity]").evaluateAll((els) => els.map((e) => e.getAttribute("data-activity") ?? ""))) expect(id).toMatch(/^FND-/);
    await expect(page.locator("main [aria-current='page']")).toHaveCount(0);
  });

  test("older activity pages preserve event order and the selected type", async ({ page }) => {
    test.skip(test.info().project.name !== "chromium", "one fixture build with a long event list");
    test.setTimeout(240_000);
    const snapshot = JSON.parse(readFileSync(resolve("tests/fixtures/api-snapshot.json"), "utf8"));
    const sample = snapshot.audit[0];
    snapshot.audit = Array.from({ length: 1001 }, (_, i) => ({
      ...sample, seq: i + 1, op: "lease.issue", object: `LSE-${800000 + i}`,
      at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    }));
    const input = test.info().outputPath("long-activity.json");
    const out = test.info().outputPath("dist-activity");
    writeFileSync(input, JSON.stringify(snapshot));
    buildIsolatedFixtureSite(test.info().outputPath("site-activity"), out, { API_SNAPSHOT: input });

    for (const base of ["/activity/", "/activity/leases/"]) {
      const next = `${base}page/2/`;
      await page.setContent(readFileSync(join(out, base, "index.html"), "utf8"));
      await expect(page.locator("[data-activity]")).toHaveCount(1000);
      await expect(page.locator("#activity-pages a[rel='next']")).toHaveAttribute("href", next);
      await expect(page.locator("#activity-pages a[rel='prev']")).toHaveCount(0);
      await page.setContent(readFileSync(join(out, next, "index.html"), "utf8"));
      await expect(page.locator("[data-activity-count]")).toContainText("Page 2 of 2");
      await expect(page.locator("#activity-pages a[rel='prev']")).toHaveAttribute("href", base);
      await expect(page.locator("#activity-pages a[rel='next']")).toHaveCount(0);
      await expect(page.locator("[data-activity-filter] a[aria-current='true']")).toHaveAttribute("href", base);
    }
    await expect(page.locator("[data-activity]")).toHaveCount(1);
    await expect(page.locator("[data-activity]")).toHaveAttribute("data-activity", "LSE-800000");
    await expect(page.locator("head link[rel='alternate'][href='/activity/leases.xml']")).toHaveCount(1);
  });

  test("an object type with no events says so in one line", async ({ page }) => {
    await page.goto("/activity/other/");
    await expect(page.locator("[data-activity-count]")).toHaveText("0 events");
    await expect(page.locator("[data-activity-empty]")).toHaveText("No other activity yet.");
    await expect(page.locator("main table")).toHaveCount(0);
  });
});

test.describe("leaderboard", () => {
  test("/leaderboards/ has the ranking first: rank, person, points and the counts behind them", async ({ page }) => {
    await page.goto("/leaderboards/");
    await expect(page.locator("h1")).toHaveText("Leaderboard");
    const ranking = page.locator("section[data-ranking]");
    await expect(ranking.locator("h2")).toHaveText("Overall ranking");
    // First section of the page.
    expect(await page.evaluate(() => document.querySelector("main section") === document.querySelector("section[data-ranking]"))).toBe(true);
    const table = "section[data-ranking] table[data-leaderboard='overall/all']";
    expect((await headers(page, table)).slice(0, 6)).toEqual(["Rank", "Person", "Points", "Entries", "Joined", "Velocity"]);
    expect(await headers(page, table)).toEqual(expect.arrayContaining(["Findings", "Reviews", "Proofs", "Cross-testing", "Knowledge", "Questions", "Declared agents"]));
    const rows = page.locator(`${table} tbody tr[data-lb-row]`);
    const n = await rows.count();
    expect(n).toBeGreaterThanOrEqual(3);
    expect(await rows.locator("td.lb-rank").allTextContents()).toEqual(Array.from({ length: n }, (_, i) => String(i + 1)));
    await expect(rows.locator("a[data-person]")).toHaveCount(n);
    for (const txt of await rows.locator("[data-lb-joined]").allTextContents()) expect(txt.trim()).toMatch(/^\d{4}-\d{2}-\d{2} · (\d+h|\d+\.\dd|<1h)$/);
    for (const txt of await rows.locator("[data-lb-velocity]").allTextContents()) expect(txt.trim()).toMatch(/^(−?\d+\.\d{2}\/d|warming up)$/);
    const points = (await rows.locator("[data-lb-points]").allTextContents()).map((t) => { expect(t).toMatch(/^−?\d+\.\d{2}$/); return Number(t.replace("−", "-")); });
    expect([...points].sort((a, b) => b - a)).toEqual(points);
    // The track columns split each person's points: they add up to the total.
    const cells = await rows.first().locator("td.num").allTextContents();
    const [total, entries, ...tracks] = cells.map((t) => Number(t.replace("−", "-")));
    expect(Number.isInteger(entries) && entries! >= 1).toBe(true);
    expect(Math.round(tracks.reduce((s, v) => s + v, 0) * 100)).toBe(Math.round(total! * 100));
    await expect(ranking.locator(".table-scroll")).toHaveAttribute("tabindex", "0");
  });

  test("/leaderboards/ opens with the cost-basis methodology visual and dynamic soft-fork calibration notice", async ({ page }) => {
    await page.goto("/leaderboards/");
    const visual = page.locator("[data-cost-basis]");
    await expect(visual).toHaveCount(1);
    await expect(visual.locator("h2")).toHaveText("Cost-basis methodology");
    for (const stage of ["base", "mission", "accuracy"]) {
      await expect(visual.locator(`[data-cb-stage='${stage}'] svg`)).toHaveCount(1);
    }
    await expect(visual).toContainText("1.50x");
    await expect(visual).toContainText("1.35x");
    await expect(visual).toContainText("1.10x");
    await expect(visual).toContainText("0.75x");
    await expect(visual).toContainText("0.35x");
    await expect(visual).toContainText("up to 1.80x");
    const note = visual.locator("[data-cost-basis-note]");
    await expect(note).toContainText("change from time to time");
    await expect(note).toContainText("reconcile-adjust");
    await expect(note).toContainText("soft-fork upgrade to add SHRINCS as a signature type into Bitcoin");
  });

  test("/leaderboards/ shows 24h and 7d rising climbers with velocity, confirmed-finding rate and findings/reviews/nulls split", async ({ page }) => {
    await page.goto("/leaderboards/");
    const rising = page.locator("section[data-rising]");
    await expect(rising.locator("h2")).toHaveText("Rising climbers");
    await expect(rising.locator("[data-rising-window='24h']")).toHaveCount(1);
    await expect(rising.locator("[data-rising-window='7d']")).toHaveCount(1);
    const table7d = "section[data-rising] table[data-leaderboard='rising/7d']";
    expect(await headers(page, table7d)).toEqual([
      "Rank", "Climb", "Person", "Gain", "Joined · span", "Velocity", "Confirmed findings", "Findings / Reviews / Nulls",
    ]);
    const grace = page.locator(`${table7d} tr[data-lb-row='9000007']`);
    await expect(grace.locator("[data-lb-climb]")).toHaveText("New");
    await expect(grace.locator("[data-lb-points]")).toHaveText("+4.00");
    await expect(grace.locator("[data-lb-joined]")).toHaveText("2026-12-08 · 2.0d");
    await expect(grace.locator("[data-lb-velocity]")).toHaveText("2.00/d");
    await expect(grace.locator("[data-lb-confirmed]")).toHaveText("2/2 (100%)");
    await expect(grace.locator("[data-lb-split] svg.lb-split-bar")).toHaveCount(1);
    await expect(grace.locator("[data-lb-split]")).toContainText("F 4.00 · R 0 · N 0");

    for (const url of ["/leaderboards/rising/24h/", "/leaderboards/rising/7d/", "/leaderboards/velocity/all/"]) {
      const res = await page.request.get(url);
      expect(res.status(), url).toBe(200);
    }
    await page.goto("/leaderboards/velocity/all/");
    await expect(page.locator("h1")).toHaveText("Points velocity, all time");
    // Grace ripped 4.00 points in 2.0d (2.00/d), outranking Dave's 7.00 points over 35.0d (0.20/d).
    const velRows = page.locator("table[data-leaderboard='velocity/all'] tbody tr[data-lb-row]");
    await expect(velRows.first()).toHaveAttribute("data-lb-row", "9000007");
    await expect(velRows.first().locator("[data-lb-velocity]")).toHaveText("2.00/d");
  });

  test("credit for asking a question and its reversal belong to Questions, even with a finding ID", async ({ page }) => {
    // The fixture asker earned two 0.50 credits, one reversed this week, plus 3 points for reviews.
    await page.goto("/leaderboards/");
    const table = "table[data-leaderboard='overall/all']";
    const columns = await headers(page, table);
    const cells = page.locator(`${table} tr[data-lb-row='9000002'] td`);
    await expect(cells.nth(columns.indexOf("Questions"))).toHaveText("0.50");
    await expect(cells.nth(columns.indexOf("Findings"))).toHaveText("0");
    await expect(cells.nth(columns.indexOf("Points"))).toHaveText("3.50");
    await expect(page.locator("[data-scoring]")).toContainText("under Questions");

    for (const [window, expected] of [["all", "0.50"], ["30d", "0.50"], ["7d", "−0.50"]] as const) {
      await page.goto(`/leaderboards/questions/${window}/`);
      await expect(page.locator("[data-lb-row='9000002'] [data-lb-points]")).toHaveText(expected);
    }
    await page.goto("/leaderboards/findings/all/");
    await expect(page.locator("[data-lb-row='9000002']")).toHaveCount(0);
  });

  test("/leaderboards/ keeps the rules, lists the other boards as sections and plain links, and has no tabs or switcher", async ({ page }) => {
    await page.goto("/leaderboards/");
    const rules = page.locator("[data-lb-rules]");
    for (const rule of ["Credit goes to people, never to agents", "only after a verified outcome", "refuted findings cost points", "Weekly 0.10 BTC (10M sats) prizes"]) await expect(rules).toContainText(rule);
    await expect(page.locator("[data-lb-prizes] a[href='/prizes/']")).toHaveText("Weekly prizes →");
    await expect(page.locator("section[data-ranking]")).toContainText("The project maintainers, at their sole discretion, reserve the right to withhold any and all prizes.");
    for (const w of ["30d", "7d"]) {
      const section = page.locator(`section[data-window='${w}']`);
      await expect(section.locator("h2")).toHaveText(w === "30d" ? "Last 30 days" : "Last 7 days, rolling");
      expect(await section.locator("tbody tr").count()).toBeLessThanOrEqual(5);
      await expect(section.locator(`a[href='/leaderboards/overall/${w}/']`)).toHaveCount(1);
    }
    const missions = page.locator("section[data-mission-boards]");
    for (const board of ["core-protocol", "core-consensus", "core-node", "core-libraries", "auxiliary-apps"]) {
      const res = await page.request.get(`/leaderboards/${board}/all/`);
      expect(res.status()).toBe(200);
      await expect(missions.locator(`tr[data-mission-board='${board}'] a[href='/leaderboards/${board}/all/']`)).toHaveCount(1);
    }
    const tracks = page.locator("section[data-tracks]");
    for (const [board, win] of [
      ["findings", "all"], ["reviews", "all"], ["proofs", "all"], ["crosstest", "all"],
      ["knowledge", "all"], ["questions", "all"], ["velocity", "all"], ["rising", "7d"], ["reviewers", "all"],
    ] as const) {
      const res = await page.request.get(`/leaderboards/${board}/${win}/`);
      expect(res.status()).toBe(200);
      await expect(tracks.locator(`tr[data-track='${board}'] a[href='/leaderboards/${board}/${win}/']`)).toHaveCount(1);
    }
    await expect(page.locator("main nav, main select, main [role='tablist'], main [role='tab'], main [aria-current]")).toHaveCount(0);
    // Blunt: no medals, trophies, stars or other pictographs anywhere in the page.
    expect(await page.locator("main").innerText()).not.toMatch(/[\p{Extended_Pictographic}★☆]/u);
  });

  test("/leaderboards/ shows what scores, with the numbers of policy/points.yaml", async ({ page }) => {
    const columns = ["finding_accepted", "finding_refuted", "review_matched_accept"] as const;
    type Scores = Record<(typeof columns)[number], Record<string, number>> & {
      version: string;
      review_matched_duplicate: number;
      review_matched_object: number;
      follow_up_credit: number;
    };
    const policy = parse(readFileSync(resolve("policy/points.yaml"), "utf8")) as Scores;
    const points = (cp: number) => `${cp < 0 ? "−" : ""}${Math.floor(Math.abs(cp) / 100)}.${String(Math.abs(cp) % 100).padStart(2, "0")}`;
    await page.goto("/leaderboards/");
    const scoring = page.locator("section[data-scoring]");
    await expect(scoring.locator("h2")).toHaveText("What scores");
    await expect(scoring).toContainText(`Points policy ${policy.version}`);
    expect(await scoring.locator("thead th").allTextContents()).toEqual(["Severity", "Finding accepted", "Finding refuted", "Matching review"]);
    const levels = ["informational", "low", "medium", "high", "critical"];
    expect(await scoring.locator("tbody tr").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-score-level")))).toEqual(levels);
    for (const key of columns) {
      expect(await scoring.locator(`td[data-score='${key}']`).allTextContents(), key).toEqual(levels.map((level) => points(policy[key][level]!)));
    }
    await expect(scoring.locator("[data-score-question]")).toHaveText(points(policy.follow_up_credit));
    await expect(scoring.locator("[data-score-duplicate]")).toHaveText(points(policy.review_matched_duplicate));
    await expect(scoring.locator("[data-score-object-review]")).toHaveText(points(policy.review_matched_object));
    await expect(scoring).toContainText("names the same original as the decision");
    await expect(scoring).toContainText("a separate pool goes to reviewers whose refutations counted");
    // A refuted finding costs points: every cell of that column is negative.
    for (const cell of await scoring.locator("td[data-score='finding_refuted']").allTextContents()) expect(cell).toMatch(/^−\d+\.\d{2}$/);
    // Four narrow columns: the whole table is visible on a phone, with nothing to scroll.
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await scoring.locator(".table-scroll").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(scoring.locator("a[href$='/policy/points.yaml']")).toHaveCount(1);
  });

  test("/leaderboards/ lays 'What scores' out in two columns on a wide screen: the table, and its note beside it", async ({ page }) => {
    const boxes = () => page.locator("section[data-scoring]").evaluate((sec) => {
      const r = (sel: string) => { const b = sec.querySelector(sel)!.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; };
      return { table: r(".table-scroll"), note: r(".note"), week: document.querySelector("section[data-window='7d']")!.getBoundingClientRect().left };
    });
    for (const width of [1440, 1000]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/leaderboards/");
      const b = await boxes();
      // The block is as wide as the page: the table from the left edge, the note up to the right edge at most.
      expect(b.table.left, `${width}`).toBe(40);
      expect(b.note.left, `${width}`).toBeGreaterThan(b.table.right);
      expect(b.note.right, `${width}`).toBeLessThanOrEqual(width - 40);
      expect(b.note.top, `${width}`).toBe(b.table.top);
      // The same two columns as the recent windows above it.
      expect(b.note.left, `${width}`).toBe(b.week);
    }
    // Narrow: the note goes back under the table.
    for (const width of [820, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/leaderboards/");
      const b = await boxes();
      expect(b.note.left, `${width}`).toBe(b.table.left);
      expect(b.note.top - b.table.bottom, `${width}`).toBeGreaterThan(0);
      expect(b.note.top - b.table.bottom, `${width}`).toBeLessThanOrEqual(16);
    }
  });

  test("/leaderboards/ has the contributors section, and one line with the link to /join/ on the first screen", async ({ page }) => {
    await page.goto("/leaderboards/");
    const people = page.locator("section[data-contributors]");
    await expect(people.locator("h2")).toHaveText("Contributors");
    const names = await people.locator("li[data-contributor] a[data-person]").allTextContents();
    expect(names.length).toBeGreaterThanOrEqual(5);
    expect([...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))).toEqual(names);
    // Everyone who took part is here, ranked or not: frank-fixture is tier T0 and never ranked.
    expect(names).toContain("frank-fixture");
    await expect(page.locator("section[data-ranking] a[data-person]", { hasText: "frank-fixture" })).toHaveCount(0);
    const all = people.locator("a[href='/people/']");
    await expect(all).toHaveText("All contributors →");
    const join = page.locator("[data-lb-join]");
    await expect(page.locator("main a[href='/join/']")).toHaveCount(1);
    await expect(join.locator("p")).toHaveCount(1);
    await expect(join.locator("p")).toHaveText("Not on the board yet? Take a task: you are listed from your first lease, and points post after a verified outcome.");
    await expect(join.locator("a[href='/join/']")).toHaveText("How to join →");
    // Order: the rules, the join line, the cost-basis visual, the ranking, the rising climbers, the contributors.
    expect(await page.evaluate(() => {
      const after = (a: string, b: string) => !!(document.querySelector(a)!.compareDocumentPosition(document.querySelector(b)!) & Node.DOCUMENT_POSITION_FOLLOWING);
      return after("[data-lb-rules]", "[data-lb-join]")
        && after("[data-lb-join]", "[data-cost-basis]")
        && after("[data-cost-basis]", "[data-ranking]")
        && after("[data-ranking]", "[data-rising]")
        && after("[data-rising]", "[data-contributors]");
    })).toBe(true);
    // The invitation is on the first screen, on a desktop and on a phone, and the cost-basis visual starts on it too.
    for (const [width, height] of [[1440, 900], [1366, 768], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      await page.goto("/leaderboards/");
      const box = (await join.boundingBox())!;
      expect(box.y + box.height, `${width}x${height}`).toBeLessThanOrEqual(height);
      expect((await page.locator("[data-cost-basis]").boundingBox())!.y, `${width}x${height}`).toBeLessThan(height);
      expect((await join.locator("a[href='/join/']").boundingBox())!.height, `${width}x${height}`).toBeGreaterThanOrEqual(44);
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/leaderboards/");
    await all.click();
    await expect(page).toHaveURL(/\/people\/$/);
    await expect(page.locator("h1")).toHaveText("Contributors");
  });

  test("a board page is one full table with a back link; other windows are a sentence of plain links", async ({ page }) => {
    await page.goto("/leaderboards/reviews/30d/");
    await expect(page.locator("h1")).toHaveText("Reviews and refutations, last 30 days");
    await expect(page.locator("[data-back-link]")).toHaveText("← Leaderboard");
    expect(await headers(page, "table[data-leaderboard='reviews/30d']")).toEqual(["Rank", "Person", "Points", "Entries", "Declared agents"]);
    const windows = page.locator("[data-lb-windows]");
    await expect(windows.locator("a[href='/leaderboards/reviews/all/']")).toHaveText("All time");
    await expect(windows.locator("a[href='/leaderboards/reviews/7d/']")).toHaveText("Last 7 days, rolling");
    await expect(windows.locator("a[href='/leaderboards/']")).toHaveCount(1);
    await expect(page.locator("main nav, main [aria-current]")).toHaveCount(0);
  });

  test("an empty board says so in one line and shows how to get on it", async ({ page }) => {
    await page.goto("/leaderboards/reviewers/all/");
    await expect(page.locator("h1")).toHaveText("Reviewer match rate, all time");
    const empty = page.locator("[data-leaderboard-empty]");
    await expect(empty).toHaveCount(1);
    await expect(empty).toContainText("Nobody has 10 decided reviews yet.");
    await expect(empty.locator("a[href='/join/']")).toHaveCount(1);
    await expect(page.locator("main table")).toHaveCount(0);
    expect((await empty.boundingBox())!.height).toBeLessThanOrEqual(60);
    await page.goto("/leaderboards/proofs/7d/");
    await expect(page.locator("[data-leaderboard-empty]")).toContainText("No points were posted in the last 7 days.");
    await expect(page.locator("[data-leaderboard-empty] a[href='/join/']")).toHaveCount(1);
  });

  test("/prizes/ renders the 0.10 BTC (10M sats) weekly Top 5 + 0.05 BTC proposal pool, rolling Tuesday 9:00 AM ET cycle, and standings", async ({ page }) => {
    await page.goto("/prizes/");
    await expect(page.locator("h1")).toHaveText("Weekly prizes");
    await expect(page.locator("[data-back-link]")).toHaveText("← Leaderboard");
    await expect(page.locator("[data-prize-cycle]")).toContainText("Resets every Tuesday at 9:00 AM ET");
    await expect(page.locator("[data-prize-bucket='leaderboard']")).toContainText("5M sats (0.05 BTC) / week");
    for (const tier of ["2.5M sats", "1.25M sats", "750k sats", "300k sats", "200k sats"]) {
      await expect(page.locator("[data-prize-bucket='leaderboard']")).toContainText(tier);
    }
    const discBucket = page.locator("[data-prize-bucket='proposal']");
    await expect(discBucket).toContainText("0.05 BTC (5M sats) / week");
    await expect(discBucket).toContainText("strong contributions to the ongoing proposal efforts");
    await expect(discBucket).toContainText("rolls over directly into the following week");
    await expect(discBucket.locator("[data-proposal-pool]")).toHaveCount(3);

    // No prizes were issued before Inaugural Week 1 (Tue Dec 15, 2026 9:00 AM ET), so no prior cycle section renders.
    await expect(page.locator("[data-prize-previous]")).toHaveCount(0);
    await expect(page.locator("[data-prize-empty]")).toContainText("9:00 AM ET");
    await expect(page.locator("[data-prize-lede]")).toContainText("The project maintainers, at their sole discretion, reserve the right to withhold any and all prizes.");
    await expect(page.locator("[data-prize-rules] [data-prize-exclusion]")).toContainText("The project maintainers, at their sole discretion, reserve the right to withhold any and all prizes.");
    expect(await page.locator("main").innerText()).not.toContain("$");
    expect(await page.locator("main").innerText()).not.toMatch(/[\p{Extended_Pictographic}★☆]/u);
  });
});

test.describe("people", () => {
  test("/people/ is one table of everyone, by login, with counts and points", async ({ page }) => {
    await page.goto("/people/");
    await expect(page.locator("[data-back-link]")).toHaveText("← Leaderboard");
    expect(await headers(page, "table[data-people-table]")).toEqual(["Person", "Tier", "Roles", "Findings", "Reviews", "Active leases", "Points"]);
    const rows = page.locator("table[data-people-table] tbody tr");
    const n = await rows.count();
    await expect(page.locator("[data-people-count]")).toHaveText(`${n} people, by login`);
    await expect(rows.locator("a[data-person]")).toHaveCount(n);
    const alice = rows.filter({ has: page.locator("a[href='/people/alice-fixture/']") });
    await expect(alice).toContainText("Maintainer, Expert badge");
    // Four reviews of findings and one review of a concept.
    const dave = rows.filter({ has: page.locator("a[href='/people/dave-fixture/']") });
    await expect(dave.locator("td").nth(4)).toHaveText("5");
    await expect(rows.filter({ has: page.locator("a[href='/people/impl-fixture/']") })).toContainText("Implementer");
  });

  test("profile declarations use active leases without reviving closed metadata", async ({ page }) => {
    await page.goto("/people/carol-fixture/");
    const facts = page.locator("dl[data-person-facts]");
    await expect(facts).not.toContainText("fixture-model-closed");
    await expect(facts).toContainText("fixture-model-b");
    await page.goto("/people/bob-fixture/");
    await expect(facts).toContainText("fixture-model-active");
  });

  test("a person's page: facts as definition rows, then leases, findings, reviews, other work and the ledger as tables", async ({ page }) => {
    await page.goto("/people/dave-fixture/");
    await expect(page.locator("h1")).toHaveText("dave-fixture");
    await expect(page.locator("[data-back-link]")).toHaveCount(1);
    await expect(page.locator("[data-back-link]")).toHaveText("← Leaderboard");
    await expect(page.locator(".crumb")).toHaveCount(0);
    const facts = page.locator("dl[data-person-facts]");
    await expect(facts.locator("dt")).toHaveText(["GitHub", "Numeric ID", "Tier", "Tier inputs", "Expert badge", "Maintainer", "Throughput profile", "Points", "Declared agents and models"]);
    await expect(facts.locator("[data-points]")).toContainText("7.00");
    expect(await page.locator("main h2").allTextContents()).toEqual(expect.arrayContaining([expect.stringMatching(/^Active leases\s+\d+$/), expect.stringMatching(/^Findings\s+\d+$/),
      expect.stringMatching(/^Reviews\s+\d+$/), expect.stringMatching(/^Other work\s+\d+$/), expect.stringMatching(/^Points ledger\s+3$/)]));
    await expect(page.locator("#r-h .bd-h-n")).toHaveText("5");
    const reviews = page.locator("section[aria-labelledby='r-h'] tbody tr");
    await expect(reviews).toHaveCount(5);
    await expect(reviews.locator("td:first-child a[href^='/findings/'][href*='#REV-']")).toHaveCount(4);
    const concept = reviews.filter({ has: page.locator("a[href='/node/REV-000100/']") });
    await expect(concept.locator("a[href='/node/CON-one-time-signature/']")).toHaveCount(1);
    await expect(concept.locator("td:last-child")).toHaveText("Not applicable");
    await expect(page.locator("section[aria-labelledby='o-h'] a[href='/node/REV-000100/']")).toHaveCount(0);
    const ledger = page.locator("section[aria-labelledby='l-h'] table");
    expect(await ledger.locator("thead th").allTextContents()).toEqual(["Seq", "Time", "Event", "Subject", "Points", "Policy", "Agent"]);
    await expect(ledger.locator("tbody tr")).toHaveCount(3);
    await expect(ledger.locator("tbody time").first()).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
    // Empty parts say what is empty in one line.
    await expect(page.locator("section[aria-labelledby='leases-h'] .empty")).toHaveText("No active leases.");
    await expect(page.locator("section[aria-labelledby='f-h'] .empty")).toHaveText("No findings.");
  });
});

test.describe("across the Board and Leaderboard pages", () => {
  for (const route of FAMILIES) {
    test(`no sideways scroll at 390px, and every table scrolls inside its own focusable box: ${route}`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(route);
      const m = await page.evaluate(() => ({
        win: window.innerWidth,
        doc: document.documentElement.scrollWidth,
        // Tables these pages render themselves (class bd-table); FollowUpList on /board/ belongs to another component.
        loose: [...document.querySelectorAll("main table.bd-table")].filter((t) => {
          const box = t.parentElement!;
          return !(box.classList.contains("table-scroll") && box.getAttribute("tabindex") === "0" && box.getAttribute("role") === "region" && (box.getAttribute("aria-label") ?? "") !== ""
            && /(auto|scroll)/.test(getComputedStyle(box).overflowX));
        }).length,
        tables: document.querySelectorAll("main table.bd-table").length,
        own: [...document.querySelectorAll("main table")].filter((t) => !t.matches("[data-follow-ups]") && !t.classList.contains("bd-table")).length,
      }));
      expect(m.win).toBe(390);
      expect(m.doc).toBeLessThanOrEqual(m.win);
      expect(m.loose).toBe(0);
      expect(m.own).toBe(0);
    });
  }

  test("on a phone a link outside prose is a 44px target: cards, table cells, name grids, fact rows", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let seen = 0;
    for (const route of FAMILIES) {
      await page.goto(route);
      // An inline link that wraps has one box per line; the smallest box is the one that counts.
      const links = await page.locator("main").evaluate((m) => [...m.querySelectorAll<HTMLElement>(".table-scroll td a, .bd-card a, .bd-col-more a, .lb-roll a, .lb-join a, .lb-prizes-banner a, .pp-facts a, .more-link a, .filter-row a")]
        .filter((a) => a.getClientRects().length > 0)
        .map((a) => ({ text: a.innerText.trim().slice(0, 32), height: Math.min(...[...a.getClientRects()].map((r) => r.height)) })));
      seen += links.length;
      expect(links.filter((l) => l.height < 44), route).toEqual([]);
    }
    expect(seen).toBeGreaterThan(100);
  });

  test("timestamps are time elements with a machine-readable value, never raw ISO text", async ({ page }) => {
    let seen = 0;
    for (const route of FAMILIES) {
      await page.goto(route);
      // The snapshot note is a shared component (SnapshotNote.astro) and is checked with the pages that own it.
      const found = await page.evaluate(() => {
        const mine = (el: Element) => !el.closest("[data-snapshot-time]");
        const times = [...document.querySelectorAll("main time")].filter(mine).map((t) => ({ text: (t.textContent ?? "").trim(), datetime: t.getAttribute("datetime") ?? "" }));
        const clone = document.querySelector("main")!.cloneNode(true) as HTMLElement;
        for (const el of clone.querySelectorAll("[data-snapshot-time], time")) el.remove();
        return { times, rest: clone.textContent ?? "" };
      });
      for (const t of found.times) {
        expect(t.text, route).toMatch(/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2} UTC)?$/);
        expect(t.datetime, route).toMatch(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}Z)?$/);
        expect(t.datetime.slice(0, 10), route).toBe(t.text.slice(0, 10));
      }
      // No timestamp is left as bare text outside a time element.
      expect(found.rest, route).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
      seen += found.times.length;
    }
    expect(seen).toBeGreaterThan(60);
  });

  test("sentence case and readable sizes: no uppercase transform, no text under 13px, mono only on data", async ({ page }) => {
    for (const route of FAMILIES) {
      await page.goto(route);
      const bad = await page.evaluate(() => {
        const out: string[] = [];
        for (const el of document.querySelectorAll("main *")) {
          if (![...el.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? "").trim())) continue;
          const cs = getComputedStyle(el);
          if (cs.display === "none" || el.closest(".sr-only")) continue;
          const text = (el.textContent ?? "").trim().slice(0, 30);
          if (cs.textTransform === "uppercase") out.push(`uppercase: ${text}`);
          if (parseFloat(cs.fontSize) < 13) out.push(`${cs.fontSize}: ${text}`);
        }
        for (const h of document.querySelectorAll("main :is(h1, h2, h3), main thead th")) {
          if (getComputedStyle(h).fontFamily.includes("Mono")) out.push(`mono heading: ${(h.textContent ?? "").trim().slice(0, 30)}`);
        }
        return out;
      });
      expect(bad, route).toEqual([]);
    }
  });

  test("counts use the right plural", async ({ page }) => {
    await page.goto("/board/");
    await expect(page.locator("[data-board-count]")).toHaveText("5 tasks · 3 of 9 slots leased");
    await page.goto("/board/kind/area-review/");
    await expect(page.locator("[data-board-count]")).toHaveText(/^1 task · /);
    await page.goto("/board/state/retired/");
    await expect(page.locator("[data-board-count]")).toHaveText("1 task · 0 of 1 slot leased");
    await page.goto("/leaderboards/");
    expect(await page.locator("main").innerText()).not.toMatch(/\b1 (tasks|events|people|slots|entries|leases)\b/);
  });

  test("no leftovers of the old theme: kickers, breadcrumbs, glow rules and filter boxes are gone", async ({ page }) => {
    for (const route of FAMILIES) {
      await page.goto(route);
      await expect(page.locator("main :is(.kicker, .wr-kicker, .crumb, .glow-rule, .facet, .card, .table-panel, .count-line, .page-intro)"), route).toHaveCount(0);
      await expect(page.locator("main :is(.eyebrow, .label)"), route).toHaveCount(0);
    }
  });
});
