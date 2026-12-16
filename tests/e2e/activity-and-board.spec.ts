import { expect, test } from "@playwright/test";

// Dec 16 site backlog: board scope label/open shortcut, rolling vs prize week wording, and Other/Rising split notes.
test("board total is labelled all-state and links to the open facet at 390px with filters collapsed", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/board/");
  const filter = page.locator("details[data-board-filter]");
  await expect(filter).toHaveCount(1);
  expect(await filter.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
  const head = page.locator("section[data-board-section] .section-head");
  await expect(head).toContainText("Across all task states");
  const link = head.getByRole("link", { name: "View open tasks" });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", "/board/state/open/");
  const count = head.locator("[data-board-count]");
  await expect(count).not.toContainText("Across all task states");
  await expect(count).not.toContainText("View open tasks");
  const box = (await link.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await link.click();
  await expect(page).toHaveURL(/\/board\/state\/open\/$/);
});

test("leaderboard calls the 7-day table rolling, links the prize week, and dates the prize banner", async ({ page }) => {
  await page.goto("/leaderboards/");
  const rolling = page.locator("section[data-window='7d']");
  await expect(rolling.locator(".section-head h2")).toHaveText("Last 7 days, rolling");
  await expect(rolling.locator(".section-head a[href='/prizes/']")).toBeVisible();
  // The fixture snapshot predates the inaugural Tuesday 9:00 AM ET launch, so the banner names the upcoming week.
  const banner = page.locator("[data-lb-prizes]");
  await expect(banner.locator("[data-lb-prize-week]")).toContainText("Upcoming prize week");
  await expect(banner).toContainText("Dec 15, 2026");
  await expect(banner).toContainText("Dec 22, 2026");

  await page.goto("/leaderboards/overall/7d/");
  await expect(page.locator("h1")).toHaveText("Overall ranking, last 7 days, rolling");
  await expect(page.locator("[data-rolling-note] a[href='/prizes/']")).toBeVisible();

  await page.goto("/prizes/");
  await expect(page.locator("[data-prize-cycle]")).toContainText("Resets every Tuesday at 9:00 AM ET");
  await expect(page.locator("[data-prize-standings] a[href='/leaderboards/overall/7d/']")).toContainText("not the prize week");
});

test("leaderboard explains that moved mission credits are Other in Overall and Findings/Reviews in Rising", async ({ page }) => {
  await page.goto("/leaderboards/");
  const otherNote = page.locator("[data-lb-other-note]");
  await expect(otherNote).toBeVisible();
  await expect(otherNote).toContainText("promoted misalignments");
  await expect(otherNote).toContainText("graveyard mission checks");
  await expect(otherNote).toContainText("Other");
  const splitNote = page.locator("section[data-rising] [data-lb-split-note]");
  await expect(splitNote).toContainText("Findings");
  await expect(splitNote).toContainText("Reviews");

  await page.goto("/leaderboards/rising/7d/");
  await expect(page.locator("[data-lb-split-note]")).toContainText("Other");
});
