import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

// The Atlas pages as approved (2026-12-15): /atlas/ (three core areas, Other software folded, the read line, the
// complete topic list with multi-select filters), /atlas/<area>/ and /atlas/topic/<slug>/ (complete, paged lists).
// The multi-select filters themselves are in multi-filter.spec.ts. Built from tests/fixtures/content, where two
// topics have findings: "On managing signer state" (1 medium accepted, 1 claimed-high under review, 1 duplicate)
// and "Merkle tree" (1 informational accepted).

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const STATE_TOPIC = "/atlas/topic/core-protocol-spc-state-management/";

interface ExportTopic {
  slug: string;
  stratum: string;
  finding_ids: string[];
  hold_ids: string[];
  open_task_ids: string[];
  follow_up_ids: string[];
  counts: { breaks_accepted: number; breaks_in_review: number; holds_active: number };
}

/** The topics of the site's own export (/data/), the same build as the pages. */
async function exportTopics(page: Page): Promise<ExportTopic[]> {
  const manifest = await (await page.request.get("/data/content-manifest.json")).json();
  const file = manifest.files.find((f: { name: string }) => f.name === "web-topics");
  return (await (await page.request.get(file.path)).json()).records as ExportTopic[];
}

// withRepeatedRows' handler fetches the page itself: do not let one still in flight at the end of a test fail the run.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

/** Serve a page with each row of a list repeated, to see a long list page itself. */
async function withRepeatedRows(page: Page, path: string, listId: string, times: number) {
  await page.route((url) => url.pathname === path, async (route) => {
    const res = await route.fetch();
    let html = await res.text();
    const open = html.indexOf(`id="${listId}"`);
    const start = html.indexOf(">", open) + 1;
    const tag = html.slice(html.lastIndexOf("<", open) + 1, open).trim().split(/\s/)[0]!;
    const end = html.indexOf(`</${tag}>`, start);
    const inner = html.slice(start, end);
    html = html.slice(0, start) + inner.repeat(times) + html.slice(end);
    await route.fulfill({ response: res, body: html, headers: { ...res.headers(), "content-length": String(Buffer.byteLength(html)) } });
  });
}

test("/atlas/: the three core areas side by side, Other software folded, the read line, then the topic list", async ({ page, javaScriptEnabled }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/atlas/");
  await expect(page.locator("h1")).toHaveText("Atlas");
  // No inline styles (CSP style-src 'self').
  expect(await page.content()).not.toMatch(/\sstyle="/);

  const cards = page.locator("[data-areas='cards'] [data-area-card]");
  await expect(cards).toHaveCount(3);
  await expect(cards.locator("h2")).toHaveText(["Specification and proofs", "Consensus code", "Node (non-consensus)"]);
  for (const card of await cards.all()) await expect(card).toBeVisible();
  // Side by side: the three cards share one top edge.
  const tops = await cards.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(1);
  // The phone rows are not drawn on a wide screen.
  await expect(page.locator("[data-areas='folds']")).toBeHidden();

  const first = cards.first();
  await expect(first.locator(".atlas-area-num")).toHaveText("2");
  await expect(first.locator(".atlas-area-sev")).toHaveText("No critical or high. 1 medium, 1 informational.");
  await expect(first.locator(".atlas-area-top-label")).toHaveText("Most serious topics");
  await expect(first.locator(".atlas-rows .atlas-row-title")).toHaveText(["On managing signer state", "Merkle tree"]);
  await expect(first.locator(".more-link a")).toHaveText("All 2 topics with findings →");
  // The card's links filter the list below with scripts on (data-filter); their address is the area's own page,
  // which lists exactly that area's topics with scripts off.
  await expect(first.locator(".more-link a")).toHaveAttribute("href", "/atlas/core-protocol/#topics");
  await expect(first.locator(".more-link a")).toHaveAttribute("data-filter", "?area=core-protocol");
  await expect(first.locator(".atlas-area-more a")).toHaveAttribute("href", "/atlas/core-protocol/?status=review#topics");
  await expect(first.locator(".atlas-area-more a")).toHaveAttribute("data-filter", "?area=core-protocol&status=review");
  await expect(first.locator("a.atlas-area-link")).toHaveAttribute("href", "/atlas/core-protocol/?status=accepted#topics");

  // Other software: closed until opened, its totals readable while closed.
  const other = page.locator("details#other");
  await expect(other).not.toHaveAttribute("open", "");
  await expect(other.locator("summary")).toContainText("Other software");
  await expect(other.locator("summary")).toContainText("0 accepted · 0 under review");

  // The read line, the home page's shared parts (.copyline, CopyButton): plain text with scripts off and with a copy
  // button with scripts on.
  await expect(page.locator(".copyline[data-read] .copyline-label")).toHaveText("Review the results with your agent");
  await expect(page.locator(".copyline[data-read] [data-read-line]")).toHaveText(/^Get https:\/\/\S+\/results\.txt and help me read the results of the SHRINCS review\.$/);
  const copy = page.locator(".copyline[data-read] button.copy-btn[data-copy-target='read-line']");
  await expect(copy).toHaveAttribute("data-copy-status", "read-copy-status");
  if (javaScriptEnabled) await expect(copy).toBeVisible();
  else await expect(copy).toBeHidden();

  // The topic list, most serious first; no themes, tags or scores.
  await expect(page.locator("#topics-h")).toHaveText("Topics with findings");
  const rows = page.locator("#topic-rows tr");
  await expect(rows).toHaveCount(2);
  await expect(rows.locator("a.row-title")).toHaveText(["On managing signer state", "Merkle tree"]);
  await expect(rows.first().locator(".atlas-where")).toHaveText("Specification and proofs · Specification text");
  await expect(rows.first().locator("td")).toHaveText(["On managing signer stateSpecification and proofs · Specification text1 medium accepted · 1 under review · Specification and proofs", "1 medium", "1", "–0"]);
  await expect(page.locator("#topics")).not.toContainText(/risk|invariant|theme/i);
  await expect(page.locator("#t-count")).toHaveText("2 topics");

  // The two folds under the list hold every other topic that has a check or a finding.
  await expect(page.locator("details#checks-only > summary")).toHaveText("1 topic with checks only (no findings)");
  // The second fold is named by the kinds that occur in it (the fixture's are one refuted and one withdrawn finding).
  await expect(page.locator("details#refuted-only > summary")).toHaveText("2 topics whose findings were all refuted or withdrawn");
  await expect(page.locator("details#refuted-only thead th")).toHaveText(["Topic", "Findings", "Checks held"]);

  // Menus, chips and pager need scripts; with scripts off they take no room and every row shows.
  if (javaScriptEnabled) {
    await expect(page.locator("form#tf")).toBeVisible();
    await expect(page.locator("#atlas-search")).toBeVisible();
  } else {
    await expect(page.locator("form#tf")).toBeHidden();
    await expect(page.locator("#atlas-search")).toBeHidden();
    await expect(page.locator("#tf-chips")).toBeHidden();
    for (const row of await rows.all()) await expect(row).toBeVisible();
  }
});

test("every topic with a finding or a check is reachable from /atlas/, and only those", async ({ page }) => {
  await page.goto("/atlas/");
  const linked = (sel: string) => page.locator(`${sel} a[href^='/atlas/topic/']`).evaluateAll((as) => as.map((a) => a.getAttribute("href")!));
  const listed = await linked("#topic-rows");
  const checksOnly = await linked("#checks-rows");
  const refutedOnly = await linked("#refuted-rows");
  const topics = await exportTopics(page);
  const href = (t: ExportTopic) => `/atlas/topic/${t.slug}/`;
  expect(listed.sort()).toEqual(topics.filter((t) => t.counts.breaks_accepted + t.counts.breaks_in_review > 0).map(href).sort());
  expect(checksOnly.sort()).toEqual(topics.filter((t) => t.finding_ids.length === 0 && t.counts.holds_active > 0).map(href).sort());
  expect(refutedOnly.sort()).toEqual(topics.filter((t) => t.finding_ids.length > 0 && t.counts.breaks_accepted + t.counts.breaks_in_review === 0).map(href).sort());
  // Every finding can be reached from the Atlas.
  const reached = new Set([...listed, ...refutedOnly]);
  for (const t of topics) if (t.finding_ids.length) expect(reached.has(href(t)), t.slug).toBe(true);
});

test("phone: the four areas are closed rows on the first screen and open without scripts", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/atlas/");
  await expect(page.locator("[data-areas='cards']")).toBeHidden();
  const rows = page.locator("[data-areas='folds'] details, details#other");
  await expect(rows).toHaveCount(4);
  await expect(rows.locator(".atlas-fold-title")).toHaveText(["Specification and proofs", "Consensus code", "Node (non-consensus)", "Other software"]);
  // The four rows fit the first 390x844 screen under the phone header of the approved shell (at most 96px). The
  // page's own part is measured from the top of main, so it holds under any header; under a header of the approved
  // height the rows must also end inside the window itself.
  const mainTop = (await page.locator("main").boundingBox())!.y;
  const header = (await page.locator(".site-header").boundingBox())!;
  for (const row of await rows.all()) {
    await expect(row).not.toHaveAttribute("open", "");
    const box = (await row.locator("summary").boundingBox())!;
    expect(box.y + box.height - mainTop, "the four rows fit the first screen under a 96px header").toBeLessThanOrEqual(844 - 96);
    if (header.height <= 96) expect(box.y + box.height, "the four rows end inside the first screen").toBeLessThanOrEqual(844);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  await expect(rows.first().locator(".atlas-fold-meta")).toHaveText("2 accepted · 1 under review");
  // The short sentence on a phone, the long one on a wide screen.
  await expect(page.locator(".atlas-lede-short")).toBeVisible();
  await expect(page.locator(".atlas-lede-long")).toBeHidden();

  await rows.first().locator("summary").click();
  await expect(rows.first()).toHaveAttribute("open", "");
  await expect(rows.first().locator(".atlas-area-top-label")).toBeVisible();
  const topic = rows.first().locator("a.atlas-row-title").first();
  await expect(topic).toHaveText("On managing signer state");
  expect((await topic.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  // Each topic row is the title and one line of counts.
  const first = page.locator("#topic-rows tr").first();
  await expect(first.locator(".atlas-sum")).toBeVisible();
  await expect(first.locator(".atlas-sum")).toHaveText("1 medium accepted · 1 under review · Specification and proofs");
  await expect(first.locator(".atlas-where")).toBeHidden();
  await expect(first.locator("td.atlas-acc")).toBeHidden();
});

test("the topic list pages itself 25 at a time; with scripts off every row shows", async ({ page, javaScriptEnabled }) => {
  // 2 fixture topics, each served 30 times: 60 rows.
  await withRepeatedRows(page, "/atlas/", "topic-rows", 30);
  await page.goto("/atlas/");
  const rows = page.locator("#topic-rows tr");
  await expect(rows).toHaveCount(60);
  const pager = page.locator("#t-pager");
  if (!javaScriptEnabled) {
    await expect(pager).toBeHidden();
    await expect(page.locator("#topic-rows tr:visible")).toHaveCount(60);
    return;
  }
  await expect(page.locator("#topic-rows tr:visible")).toHaveCount(25);
  await expect(page.locator("#t-range")).toHaveText("1 to 25 of 60 topics");
  await expect(page.locator("#t-prev")).toBeDisabled();
  await page.locator("#t-next").click();
  await expect(page.locator("#t-range")).toHaveText("26 to 50 of 60 topics");
  expect(new URL(page.url()).searchParams.get("page")).toBe("2");
  await page.locator("#t-next").click();
  await expect(page.locator("#t-range")).toHaveText("51 to 60 of 60 topics");
  await expect(page.locator("#topic-rows tr:visible")).toHaveCount(10);
  await expect(page.locator("#t-next")).toBeDisabled();
  // The pager follows the filters, and a filter starts again at page 1.
  await page.locator("#t-q").fill("merkle");
  await expect(page.locator("#t-count")).toHaveText("30 topics match “merkle”");
  await expect(page.locator("#t-range")).toHaveText("1 to 25 of 30 topics");
  expect(new URL(page.url()).searchParams.get("page")).toBeNull();
  // A link with a page opens that page.
  await page.goto("/atlas/?q=merkle&page=2");
  await expect(page.locator("#t-range")).toHaveText("26 to 30 of 30 topics");
});

test("topic page: the head, the jump links with their counts, and complete lists", async ({ page, javaScriptEnabled }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(STATE_TOPIC);
  await expect(page.locator(".back-link a")).toHaveText("← Atlas");
  await expect(page.locator(".atlas-topic-head .label")).toHaveText("Specification and proofs");
  await expect(page.locator("h1")).toHaveText("On managing signer state");
  await expect(page.locator("[data-topic-counts]")).toHaveText("3 findings in all, 1 of them a duplicate.");
  expect(await page.content()).not.toMatch(/\sstyle="/);

  const jumps = page.locator(".atlas-jump a");
  await expect(jumps).toHaveText(["Accepted 1", "Under review 1", "Held 0", "Open tasks 1", "Questions 0"]);
  await expect(jumps.first()).toHaveAttribute("href", "#accepted");

  const acc = page.locator("#accepted .atlas-rec");
  await expect(acc).toHaveCount(1);
  await expect(acc.locator(".atlas-rec-id")).toHaveText("FND-000001");
  await expect(acc.locator(".atlas-rec-id")).toHaveAttribute("href", "/findings/FND-000001/");
  await expect(acc.locator(".atlas-rec-meta")).toHaveText("medium3 of 3 reviews agree");

  const rev = page.locator("#review > .atlas-recs .atlas-rec");
  await expect(rev).toHaveCount(1);
  await expect(rev.locator(".atlas-chip-pending")).toHaveText("claimed high");
  await expect(rev.locator(".atlas-rec-meta")).toContainText("under review");
  await expect(rev.locator(".atlas-rec-meta")).toContainText("1 of 1 review says valid");

  // Refuted and duplicate findings: closed under "Under review".
  const refuted = page.locator("details#refuted");
  await expect(refuted).not.toHaveAttribute("open", "");
  await expect(refuted.locator("summary")).toHaveText("1 duplicate finding");
  await refuted.locator("summary").click();
  await expect(refuted.locator(".atlas-rec-meta")).toHaveText("duplicate2 of 2 reviews say duplicate");

  await expect(page.locator("#held .empty")).toHaveText("No check on this topic is held.");
  await expect(page.locator("#tasks .atlas-rec .atlas-rec-meta")).toHaveText("2 of 3 places open: 1 in progress");
  const leads = page.locator("details#leads");
  await expect(leads.locator("summary")).toHaveText("1 lead: an idea for reviewers to test, raised by merged work. It has not been sorted yet.");
  // The cap on leads per piece of work is the checker's (policy/rates.yaml follow_ups.per_pr), not a number in copy.
  await expect(leads.locator(".note")).toHaveText(/^Agents attach leads to their work, up to \d+ each; a lead is filed when the work merges\./);

  // No summary, scores, themes or graph call-out: the records, in full.
  await expect(page.locator("main")).not.toContainText(/risk score|invariant score|synthesis|lineage/i);

  // The jump row stays pinned under the header while the lists scroll.
  if (javaScriptEnabled) {
    await page.locator("#questions").scrollIntoViewIfNeeded();
    await page.mouse.wheel(0, 2000);
    const bar = await page.locator(".atlas-jump-bar").boundingBox();
    const header = await page.locator(".site-header").boundingBox();
    expect(Math.round(bar!.y)).toBe(Math.round(header!.y + header!.height));
  }
});

test("every topic page lists every record of its topic: nothing is cut", async ({ page }) => {
  for (const t of await exportTopics(page)) {
    await page.goto(`/atlas/topic/${t.slug}/`);
    const shown = await page.locator(".atlas-rec-id").evaluateAll((as) => as.map((a) => a.textContent!.trim()));
    for (const id of [...t.finding_ids, ...t.hold_ids, ...t.open_task_ids, ...t.follow_up_ids]) expect(shown, `${t.slug}: ${id}`).toContain(id);
  }
});

test("a long topic list pages itself 20 at a time, 10 on a phone; with scripts off every row shows", async ({ page, javaScriptEnabled }) => {
  await withRepeatedRows(page, STATE_TOPIC, "pg-acc", 45);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(STATE_TOPIC);
  const rows = page.locator("#pg-acc > li");
  await expect(rows).toHaveCount(45);
  const pager = page.locator("nav[data-pager='pg-acc']");
  if (!javaScriptEnabled) {
    await expect(pager).toBeHidden();
    await expect(page.locator("#pg-acc > li:visible")).toHaveCount(45);
    return;
  }
  await expect(page.locator("#pg-acc > li:visible")).toHaveCount(20);
  await expect(pager.locator(".atlas-pager-range")).toHaveText("1 to 20 of 45 accepted findings");
  await pager.locator("[data-next]").click();
  await pager.locator("[data-next]").click();
  await expect(pager.locator(".atlas-pager-range")).toHaveText("41 to 45 of 45 accepted findings");
  await expect(pager.locator("[data-next]")).toBeDisabled();
  // The focus does not fall off the disabled button.
  await expect(pager.locator("[data-prev]")).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(STATE_TOPIC);
  await expect(page.locator("#pg-acc > li:visible")).toHaveCount(10);
  await expect(pager.locator(".atlas-pager-range")).toHaveText("1 to 10 of 45 accepted findings");
});

test("an area page lists that area's topics, with no area menu", async ({ page, javaScriptEnabled }) => {
  await page.goto("/atlas/core-protocol/");
  await expect(page.locator("h1")).toHaveText("Specification and proofs");
  await expect(page.locator("[data-area-summary] .atlas-area-num")).toHaveText("2");
  await expect(page.locator("#topic-rows tr")).toHaveCount(2);
  await expect(page.locator("details[data-menu='area']")).toHaveCount(0);
  await expect(page.locator("nav.atlas-area-nav a")).toHaveText(["Consensus code", "Node (non-consensus)", "Other software"]);
  if (javaScriptEnabled) await expect(page.locator("details[data-menu='sev']")).toBeVisible();

  await page.goto("/atlas/core-consensus/");
  await expect(page.locator("h1")).toHaveText("Consensus code");
  await expect(page.locator("#topics .empty")).toHaveText("No topic in this area has an accepted finding or one under review yet.");
});

test("menus open and close by keyboard, stay inside the window at every width, and every choice is a 44px target", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "the menus need scripts");
  // The fixture's names are short; the real sub-areas run to "Explorers, benchmarks and research kits". Each menu's
  // last choice gets a name that long, so every list opens at its widest.
  const LONG = "Explorers, benchmarks and research kits";
  for (const width of [320, 390, 700, 900, 1024, 1080, 1280, 1440]) {
    await page.setViewportSize({ width, height: 700 });
    await page.goto("/atlas/");
    await page.locator("details[data-menu] .atlas-check:last-child > span").evaluateAll((spans, t) => spans.forEach((s) => (s.textContent = t)), LONG);
    await page.evaluate(async () => { await document.fonts.ready; });
    for (const key of ["area", "sub", "sev", "status"]) {
      const menu = page.locator(`details[data-menu='${key}']`);
      const button = menu.locator("summary");
      await button.focus();
      await page.keyboard.press("Enter");
      await expect(menu).toHaveAttribute("open", "");
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      // `open` changes before the native toggle event positions the list at the appropriate edge.
      await expect.poll(async () => {
        const pop = (await menu.locator(".atlas-menu-pop").boundingBox())!;
        return Math.max(-pop.x, pop.x + pop.width - width);
      }, { message: `${key} list overflow at ${width}` }).toBeLessThanOrEqual(0);
      for (const box of await menu.locator(".atlas-check").all()) {
        const b = (await box.boundingBox())!;
        expect(b.height, `${key} choice at ${width}`).toBeGreaterThanOrEqual(44);
        expect(b.x).toBeGreaterThanOrEqual(0);
        expect(b.x + b.width, `${key} choice at ${width}`).toBeLessThanOrEqual(width);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${key} menu at ${width}`).toBeLessThanOrEqual(0);
      await page.keyboard.press("Tab");
      await page.keyboard.press("Escape");
      await expect(menu).not.toHaveAttribute("open", "");
      await expect(button).toBeFocused();
    }
  }
});

test("the filter row: one row from 1080px, the search above the four menus from 700px, two by two on a phone", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "the filters need scripts");
  const tops = async () => {
    const search = (await page.locator("#tf .atlas-search-box").boundingBox())!;
    const menus = await page.locator("#tf details[data-menu]").evaluateAll((ds) => ds.map((d) => Math.round(d.getBoundingClientRect().top)));
    return { search: Math.round(search.y), menus };
  };
  for (const width of [1080, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/atlas/");
    const t = await tops();
    expect(t.menus, `one row at ${width}`).toEqual([t.search, t.search, t.search, t.search]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  }
  for (const width of [700, 900, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/atlas/");
    const t = await tops();
    expect(new Set(t.menus).size, `the four menus share a row at ${width}`).toBe(1);
    expect(t.menus[0]!, `the search is above the menus at ${width}`).toBeGreaterThan(t.search);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/atlas/");
  const t = await tops();
  expect(t.menus[0]).toBe(t.menus[1]);
  expect(t.menus[2]).toBe(t.menus[3]);
  expect(t.menus[2]!).toBeGreaterThan(t.menus[0]!);
  // An area page has three menus; they share the row with the search on a wide screen.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/atlas/core-protocol/");
  const a = await tops();
  expect(a.menus).toEqual([a.search, a.search, a.search]);
});

test("with a menu open and filters set, the Atlas passes WCAG AA in both themes", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "axe needs page scripts");
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/atlas/?sev=medium,high&status=review&q=state");
    await expect(page.locator("#tf-chips button")).toHaveCount(5);
    await page.locator("details[data-menu='sev'] summary").click();
    for (const theme of ["dark", "light"]) {
      await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
      const axe = await new AxeBuilder({ page }).withTags(TAGS).analyze();
      const bad = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
      expect(bad.map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(", ")}`), `${width} ${theme}`).toEqual([]);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(STATE_TOPIC);
  for (const theme of ["dark", "light"]) {
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    const axe = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    const bad = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(bad.map((v) => v.id), `topic page ${theme}`).toEqual([]);
  }
});
