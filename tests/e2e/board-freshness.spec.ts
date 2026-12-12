import { expect, test } from "@playwright/test";

const snapshot = "2026-12-10T12:00:00Z";
const now = Date.parse(snapshot) + 60_000;
const tasks = [
  { id: "TASK-000001", slots: 3, active: 1, fulfilled: 2, holders: ["alice-fixture"], state: "full" },
  { id: "TASK-000002", slots: 1, active: 0, fulfilled: 0, holders: [], state: "open" },
  { id: "TASK-000003", slots: 2, active: 0, fulfilled: 0, holders: [], state: "open" },
];

test.beforeEach(async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "The static board and rankings are covered by board-pages.spec.ts");
  await page.clock.install({ time: now });
  await page.route("**/data/content-manifest.json", (route) => route.fulfill({
    json: { schema: "shrincs-content-manifest/1", generated_from_snapshot: snapshot },
  }));
});

for (const path of ["/board/", "/board/state/open/"]) {
  test(`updates slot totals, names and changed state without moving the reader on ${path}`, async ({ page }) => {
    let request = 0;
    await page.route("**/api/v1/board", (route) => {
      request++;
      const updated = { ...tasks[0], active: 0, holders: [], state: "open" };
      const current = request === 1 ? tasks : request === 2 ? [updated] : [updated, ...tasks.slice(1)];
      return route.fulfill({ json: { schema: "shrincs-board/1", generated_at: new Date(now + (request - 1) * 60_000), tasks: current } });
    });
    await page.goto(path);
    const row = page.locator('[data-task="TASK-000001"]');
    const summary = page.locator("[data-board-count]");
    await expect(row.locator("[data-holders] a")).toHaveAttribute("href", "/people/alice-fixture/");
    await expect(row).toContainText("Now full");
    await expect(summary).toContainText(/1 of \d+ slots leased · 2 fulfilled/);
    await expect(page.locator("[data-slot-update]")).toContainText("12:01 UTC");
    await expect(page.locator("[data-new-snapshot]")).toBeHidden();
    await row.locator('a[href="/node/TASK-000001/"]').focus();
    await page.clock.fastForward(60_000);
    await expect(page.locator("[data-slot-update]")).toContainText("Refresh delayed");
    await expect(row).toContainText("alice-fixture");
    await page.clock.fastForward(60_000);
    await expect(summary).toContainText(/0 of \d+ slots leased · 2 fulfilled/);
    await expect(row.locator("[data-holders] a")).toHaveCount(0);
    await expect(row).not.toContainText("Now full");
    await expect(row.locator('a[href="/node/TASK-000001/"]')).toBeFocused();
  });
}

test("leaderboard signals a newer publication without polling leases or reordering scores", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (r) => requests.push(new URL(r.url()).pathname));
  await page.goto("/leaderboards/");
  const refresh = page.locator("[data-new-snapshot]");
  await expect(refresh).toBeHidden();
  const ranking = await page.locator("[data-ranking] tbody").textContent();
  await page.route("**/data/content-manifest.json", (route) => route.fulfill({
    json: { schema: "shrincs-content-manifest/1", generated_from_snapshot: new Date(now) },
  }));
  await page.clock.fastForward(60_000);
  await expect(refresh).toBeVisible();
  await expect(refresh).toHaveAttribute("href", "/leaderboards/");
  expect(await page.locator("[data-ranking] tbody").textContent()).toBe(ranking);
  expect(requests.filter((p) => p.startsWith("/api/"))).toEqual([]);
});
