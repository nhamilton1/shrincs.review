import { expect, test, type Page } from "@playwright/test";

// Fig. 1 on the home page: server-rendered SVG in the shared figure frame, external /js/merkle-hero.js,
// Pause/Play, reduced motion. The server's frame is the script's first frame (no flash): counter 3 mid-signing.
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'";
const STATIC = "AUTH PATH · depth 4 · 4 sibling hashes";

// withCsp's handler fetches every request itself: do not let one still in flight at the end of a test fail the run.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

async function withCsp(page: Page) {
  const problems: string[] = [];
  page.on("console", (m) => { if (m.type() === "error") problems.push(m.text()); });
  page.on("pageerror", (e) => problems.push(String(e)));
  await page.route("**/*", async (route) => {
    if (new URL(route.request().url()).pathname.startsWith("/api/")) {
      await route.fulfill({ status: 204, body: "" });
      return;
    }
    const res = await route.fetch();
    const headers = { ...res.headers() };
    if ((headers["content-type"] ?? "").includes("text/html")) headers["content-security-policy"] = CSP;
    await route.fulfill({ response: res, headers });
  });
  return problems;
}

test("the hero SVG renders as a complete static frame", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const fig = page.locator("[data-merkle-hero]");
  await expect(fig.locator("svg[role='img']")).toBeVisible();
  await expect(fig.locator("[data-node]")).toHaveCount(15);
  await expect(fig.locator("[data-edge]")).toHaveCount(14);
  await expect(fig.locator("[data-node='l3']")).toHaveClass(/fg-node--key/);
  await expect(fig.locator("[data-node='s3']")).toHaveClass(/fg-node--path/);
  await expect(fig.locator("[data-node='s4']")).toHaveClass(/fg-node--auth/);
  for (const id of ["l0", "l1", "l2"]) await expect(fig.locator(`[data-node='${id}']`)).toHaveClass(/fg-node--spent/);
  await expect(fig.locator("[data-node='s0']")).not.toHaveClass(/fg-node--ok/);
  await expect(fig.locator("[data-leaf-text='l2']")).toHaveText("#2 spent");
  await expect(fig.locator("[data-readout-1]")).toHaveText(STATIC);
  await expect(fig.locator("[data-readout-2]")).toHaveText("Hashing up from leaf #3 to the root.");
  await expect(fig).toContainText("root · committed in the 48 B public key");
  await expect(fig.locator("figcaption")).toContainText("two signatures from one one-time key");
  await expect(fig.locator(".fig-title")).toHaveText("Fig. 1 · Stateful signing · unbalanced Merkle tree");
});

test("no JS: static frame and no pause button", async ({ page, javaScriptEnabled }) => {
  test.skip(javaScriptEnabled, "no-JS project only");
  await page.goto("/");
  const fig = page.locator("[data-merkle-hero]");
  await expect(fig.locator("[data-node='l3']")).toHaveClass(/fg-node--key/);
  await expect(fig.locator("[data-readout-1]")).toHaveText(STATIC);
  await expect(page.locator("[data-merkle-toggle]")).toBeHidden();
});

test("the animation continues from the server's frame, pauses and resumes, with no console errors under the CSP", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  const problems = await withCsp(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.clock.install(); // timers advance only when the test says so
  await page.goto("/");
  const fig = page.locator("[data-merkle-hero]");
  const btn = fig.locator("[data-merkle-toggle]");
  const r1 = fig.locator("[data-readout-1]");
  // First frame: what the server rendered, untouched.
  await expect(btn).toBeVisible();
  await expect(btn).toHaveText("Pause");
  await expect(btn).toHaveAttribute("aria-label", "Pause the animation");
  await expect(fig).toHaveAttribute("data-playing", "true");
  await expect(r1).toHaveText(STATIC);
  await expect(fig.locator("[data-node='s2']")).not.toHaveClass(/fg-node--path/);
  // One step (500 ms): the path reaches the next node up.
  await page.clock.runFor(500);
  await expect(fig.locator("[data-node='s2']")).toHaveClass(/fg-node--path/);
  await expect(r1).toHaveText(STATIC);
  // Three more steps: the root is reached and verified.
  await page.clock.runFor(1500);
  await expect(r1).toHaveText("VERIFY · counter 3 · VALID");
  await expect(fig.locator("[data-node='s0']")).toHaveClass(/fg-node--ok/);
  await btn.click();
  await expect(fig).toHaveAttribute("data-playing", "false");
  await expect(btn).toHaveText("Play");
  await expect(btn).toHaveAttribute("aria-label", "Play the animation");
  await page.clock.runFor(3000);
  await expect(r1).toHaveText("VERIFY · counter 3 · VALID");
  await btn.click();
  await expect(fig).toHaveAttribute("data-playing", "true");
  await expect(btn).toHaveText("Pause");
  // Two more steps: counter 3 is spent and counter 4 signs.
  await page.clock.runFor(1000);
  await expect(r1).toHaveText("SIGN · counter 4 · one-time key #4");
  await expect(fig.locator("[data-leaf-text='l3']")).toHaveText("#3 spent");
  await expect(fig.locator("[data-node='l4']")).toHaveClass(/fg-node--key/);
  expect(problems).toEqual([]);
});

test("the sequence ends with every leaf spent, then builds the tree again", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.clock.install();
  await page.goto("/");
  const fig = page.locator("[data-merkle-hero]");
  const r1 = fig.locator("[data-readout-1]");
  await expect(r1).toHaveText(STATIC);
  // Ticks 34..84 finish counters 3 to 7; tick 84 is the first "all spent" frame of an 87-tick cycle.
  await page.clock.runFor(500 * (84 - 33));
  await expect(r1).toHaveText("ALL 8 LEAVES SPENT");
  await expect(fig.locator("[data-readout-2]")).toContainText("stateless path");
  await expect(fig.locator(".fg-node--spent")).toHaveCount(8);
  await page.clock.runFor(500 * 3);
  await expect(r1).toHaveText("BUILD · level 0 of 7");
  await expect(fig.locator("[data-node='s1']")).toHaveClass(/fg-hidden/);
  await expect(fig).toHaveAttribute("data-phase", "build");
});

// The fake clock keeps real time between runFor calls, so these tests compare ticks instead of naming them.
const tickOf = async (page: Page) => Number(await page.locator("[data-merkle-hero]").getAttribute("data-tick"));

test("the timer stops while the tab is hidden and picks up where it stopped; Pause still wins", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.clock.install();
  await page.goto("/");
  const fig = page.locator("[data-merkle-hero]");
  const btn = fig.locator("[data-merkle-toggle]");
  // What the browser does when the tab goes to the background or comes back.
  const setHidden = (hidden: boolean) => page.evaluate((h) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (h ? "hidden" : "visible") });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await expect(fig).toHaveAttribute("data-running", "true");
  await page.clock.runFor(1000);
  expect(await tickOf(page)).toBeGreaterThanOrEqual(35);

  await setHidden(true);
  await expect(fig).toHaveAttribute("data-running", "false");
  const frozen = await tickOf(page);
  await page.clock.runFor(5000);
  expect(await tickOf(page)).toBe(frozen);
  // The reader did not pause it: the button and its state are left alone.
  await expect(btn).toHaveText("Pause");
  await expect(fig).toHaveAttribute("data-playing", "true");

  await setHidden(false);
  await expect(fig).toHaveAttribute("data-running", "true");
  await page.clock.runFor(1000);
  expect(await tickOf(page)).toBeGreaterThanOrEqual(frozen + 2);

  // Paused by the reader, then hidden and shown again: it stays paused.
  await btn.click();
  const paused = await tickOf(page);
  await setHidden(true);
  await setHidden(false);
  await expect(btn).toHaveText("Play");
  await expect(fig).toHaveAttribute("data-running", "false");
  await page.clock.runFor(3000);
  expect(await tickOf(page)).toBe(paused);
});

test("the timer stops while the figure is scrolled out of view", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install();
  await page.goto("/");
  const fig = page.locator("[data-merkle-hero]");
  await expect(fig).toHaveAttribute("data-running", "true");
  await page.clock.runFor(500);
  expect(await tickOf(page)).toBeGreaterThanOrEqual(34);
  await page.locator("footer").last().scrollIntoViewIfNeeded();
  await expect(fig).not.toBeInViewport();
  await expect(fig).toHaveAttribute("data-running", "false");
  const frozen = await tickOf(page);
  await page.clock.runFor(5000);
  expect(await tickOf(page)).toBe(frozen);
  await expect(fig.locator("[data-merkle-toggle]")).toHaveText("Pause");
  await fig.scrollIntoViewIfNeeded();
  await expect(fig).toHaveAttribute("data-running", "true");
  await page.clock.runFor(500);
  expect(await tickOf(page)).toBeGreaterThanOrEqual(frozen + 1);
});

test("on a phone the figure starts below the fold: the animation waits until it is scrolled to", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  // A phone's first screen with the browser's toolbars showing: at 390x844 the figure's title row just reaches the
  // bottom edge (approved home mockup, 2026-12-15), so the animation would start at once there.
  await page.setViewportSize({ width: 390, height: 664 });
  await page.clock.install();
  await page.goto("/");
  const fig = page.locator("[data-merkle-hero]");
  await expect(fig).not.toBeInViewport();
  await expect(fig).toHaveAttribute("data-running", "false");
  await page.clock.runFor(3000);
  expect(await tickOf(page)).toBe(33);
  await expect(fig.locator("[data-readout-1]")).toHaveText(STATIC);
  await fig.scrollIntoViewIfNeeded();
  await expect(fig).toHaveAttribute("data-running", "true");
  await page.clock.runFor(500);
  expect(await tickOf(page)).toBeGreaterThanOrEqual(34);
});

test("a change of the reduced-motion setting is followed while the page is open", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  const problems = await withCsp(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.clock.install();
  await page.goto("/");
  const fig = page.locator("[data-merkle-hero]");
  const btn = fig.locator("[data-merkle-toggle]");
  const readout = fig.locator("[data-readout]");
  await expect(fig).toHaveAttribute("data-running", "true");
  await page.clock.runFor(1000);
  expect(await tickOf(page)).toBeGreaterThanOrEqual(35);

  // The reader turns reduced motion on: the timer stops at once, and the button steps.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(fig).toHaveAttribute("data-motion", "reduced");
  await expect(fig).toHaveAttribute("data-playing", "false");
  await expect(fig).not.toHaveAttribute("data-running");
  await expect(btn).toHaveText("Step");
  await expect(btn).toHaveAttribute("aria-label", "Show the next step");
  await expect(readout).toHaveAttribute("aria-live", "polite");
  const frozen = await tickOf(page);
  await page.clock.runFor(5000);
  expect(await tickOf(page)).toBe(frozen);
  await btn.click();
  expect(await tickOf(page)).toBe(frozen + 1);
  await page.clock.runFor(5000);
  expect(await tickOf(page)).toBe(frozen + 1);

  // Off again: Pause/Play is back, the readout is no longer announced, and the animation goes on from there.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(fig).not.toHaveAttribute("data-motion");
  await expect(btn).toHaveText("Pause");
  await expect(btn).toHaveAttribute("aria-label", "Pause the animation");
  await expect(fig).toHaveAttribute("data-playing", "true");
  await expect(fig).toHaveAttribute("data-running", "true");
  await expect(readout).not.toHaveAttribute("aria-live");
  await page.clock.runFor(1000);
  expect(await tickOf(page)).toBeGreaterThanOrEqual(frozen + 3);

  // A reader who paused stays paused when the setting goes on and off again.
  await btn.click();
  await expect(btn).toHaveText("Play");
  const paused = await tickOf(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(btn).toHaveText("Step");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(btn).toHaveText("Play");
  await expect(fig).toHaveAttribute("data-playing", "false");
  await expect(fig).toHaveAttribute("data-running", "false");
  await page.clock.runFor(3000);
  expect(await tickOf(page)).toBe(paused);
  expect(problems).toEqual([]);
});

test("reduced motion: no autoplay, the static frame, and a Step button", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  const problems = await withCsp(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const fig = page.locator("[data-merkle-hero]");
  const btn = fig.locator("[data-merkle-toggle]");
  await expect(fig).toHaveAttribute("data-motion", "reduced");
  await expect(fig).toHaveAttribute("data-playing", "false");
  await expect(btn).toHaveText("Step");
  await expect(btn).toHaveAttribute("aria-label", "Show the next step");
  await page.waitForTimeout(1500);
  await expect(fig.locator("[data-readout-1]")).toHaveText(STATIC);
  await expect(fig.locator("[data-node='s2']")).not.toHaveClass(/fg-node--path/);
  // One press, one stage; the new readout is announced.
  await btn.click();
  await expect(fig.locator("[data-node='s2']")).toHaveClass(/fg-node--path/);
  await expect(fig.locator("[data-readout]")).toHaveAttribute("aria-live", "polite");
  await expect(fig.locator("[data-node='s2']")).toHaveCSS("transition-duration", "0s");
  expect(problems).toEqual([]);
});
