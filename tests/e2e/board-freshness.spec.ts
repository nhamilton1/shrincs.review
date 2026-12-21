import { expect, test } from "@playwright/test";

const snapshot = "2026-12-10T12:00:00Z";
const now = Date.parse(snapshot) + 60_000;
const tasks = [
  { id: "TASK-000001", slots: 3, active: 1, fulfilled: 2, holders: ["alice-fixture"], state: "full" },
  { id: "TASK-000002", slots: 1, active: 0, fulfilled: 0, holders: [], state: "open" },
  { id: "TASK-000003", slots: 2, active: 0, fulfilled: 0, holders: [], state: "open" },
];

function sampleOverview(generatedAt: string, opts: {
  entryCount?: number;
  maxSeq?: number | null;
  graceCp?: number;
  showOther?: boolean;
} = {}) {
  const graceCp = opts.graceCp ?? 1200;
  const showOther = opts.showOther ?? false;
  const daveRow = {
    rank: graceCp > 700 ? 2 : 1,
    id: 9000004,
    login: "dave-fixture",
    profile_key: "dave-fixture",
    centipoints: 700,
    entries: 3,
    joined_date: "2026-11-05",
    active_span_label: "35.0d",
    velocity_qualified: true,
    velocity_cp_per_day: 20,
    tracks: { findings: 0, reviews: 300, proofs: 0, crosstest: 0, knowledge: 0, questions: 400, other: 0 },
    agents: ["fixture-agent-cli / fixture-model-a"],
  };
  const graceRow = {
    rank: graceCp > 700 ? 1 : 2,
    id: 9000007,
    login: "grace-fixture",
    profile_key: "u9000007",
    centipoints: graceCp,
    entries: 2,
    joined_date: "2026-12-08",
    active_span_label: "2.0d",
    velocity_qualified: true,
    velocity_cp_per_day: Math.round(graceCp / 2),
    tracks: { findings: graceCp - (showOther ? 100 : 0), reviews: 0, proofs: 0, crosstest: 0, knowledge: 0, questions: 0, other: showOther ? 100 : 0 },
    agents: ["fixture-agent-cli / fixture-model-b"],
  };
  const overallRows = graceCp > 700 ? [graceRow, daveRow] : [daveRow, graceRow];
  const risingGrace = {
    rank: 1,
    id: 9000007,
    login: "grace-fixture",
    profile_key: "u9000007",
    gain_cp: graceCp,
    total_cp: graceCp,
    overall_rank: 1,
    prior_rank: null,
    rank_climb: null,
    joined_date: "2026-12-08",
    active_span_label: "2.0d",
    credited_items: 2,
    velocity_qualified: true,
    velocity_cp_per_day: Math.round(graceCp / 2),
    confirmed_findings: { accepted: 3, refuted: 0, duplicate: 0, in_review: 0, decided: 3, rate: 1 },
    split: { total_cp: graceCp, findings_cp: graceCp, reviews_cp: 0, nulls_cp: 0, other_cp: 0, substantive_cp: graceCp },
    agents: ["fixture-agent-cli / fixture-model-b"],
  };
  return {
    schema: "shrincs-leaderboards/1",
    generated_at: generatedAt,
    ledger_entry_count: opts.entryCount ?? 18,
    ledger_max_seq: opts.maxSeq === undefined ? 18 : opts.maxSeq,
    view: "overview",
    overall: { total_ranked: overallRows.length, show_other: showOther, rows: overallRows },
    rising_24h: { total_ranked: 1, rows: [risingGrace] },
    rising_7d: { total_ranked: 1, rows: [risingGrace] },
    recent_30d: {
      total_ranked: 2,
      rows: overallRows.map((r) => ({ rank: r.rank, id: r.id, login: r.login, profile_key: r.profile_key, centipoints: r.centipoints, entries: r.entries, agents: r.agents })),
    },
    recent_7d: {
      total_ranked: 1,
      rows: [{ rank: 1, id: 9000007, login: "grace-fixture", profile_key: "u9000007", centipoints: graceCp, entries: 2, agents: ["fixture-agent-cli / fixture-model-b"] }],
    },
    missions: [
      { key: "core-protocol", total_ranked: 2, leader: { id: 9000007, login: "grace-fixture", profile_key: "u9000007", centipoints: graceCp } },
      { key: "core-consensus", total_ranked: 0, leader: null },
      { key: "core-node", total_ranked: 0, leader: null },
      { key: "core-libraries", total_ranked: 0, leader: null },
      { key: "auxiliary-apps", total_ranked: 0, leader: null },
    ],
    tracks: [
      { key: "findings", total_ranked: 1, leader: { id: 9000007, login: "grace-fixture", profile_key: "u9000007", centipoints: graceCp } },
      { key: "reviews", total_ranked: 1, leader: { id: 9000004, login: "dave-fixture", profile_key: "dave-fixture", centipoints: 300 } },
      { key: "proofs", total_ranked: 0, leader: null },
      { key: "crosstest", total_ranked: 0, leader: null },
      { key: "knowledge", total_ranked: 0, leader: null },
      { key: "questions", total_ranked: 1, leader: { id: 9000004, login: "dave-fixture", profile_key: "dave-fixture", centipoints: 400 } },
    ],
    special_tracks: {
      velocity: { total_ranked: 2, leader: { id: 9000007, login: "grace-fixture", profile_key: "u9000007", velocity_cp_per_day: Math.round(graceCp / 2), active_span_label: "2.0d" } },
      rising: { total_ranked: 1, leader: { id: 9000007, login: "grace-fixture", profile_key: "u9000007", gain_cp: graceCp } },
      reviewers: { total_ranked: 0, leader: null },
    },
    contributors: {
      total_count: 2,
      rows: [
        { id: 9000004, login: "dave-fixture", profile_key: "dave-fixture", tier: "T3", centipoints: 700 },
        { id: 9000007, login: "grace-fixture", profile_key: "u9000007", tier: "T2", centipoints: graceCp },
      ],
    },
  };
}

test.describe("live hydration with JavaScript enabled", () => {
  test.beforeEach(async ({ page, javaScriptEnabled }) => {
    test.skip(!javaScriptEnabled, "The static board and rankings are covered by board-pages.spec.ts and the no-JS test below");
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

  // Issue 6944: a task with 0 slots has no slot limit. Its leases were added to the leased slots of the other tasks.
  test("names leases on tasks without a slot limit apart from the fixed slots", async ({ page }) => {
    const open = { ...tasks[1]!, slots: 0, active: 3, holders: [] };
    await page.route("**/api/v1/board", (route) => route.fulfill({
      json: { schema: "shrincs-board/1", generated_at: new Date(now), tasks: [tasks[0], open, tasks[2]] },
    }));
    await page.goto("/board/");
    const summary = page.locator("[data-board-count]");
    await expect(summary).toContainText(/ · 1 of \d+ slots leased · 3 leased with no slot limit · 2 fulfilled$/);
    await expect(page.locator('[data-task="TASK-000002"] [data-slots]')).toHaveText("3 leased, no slot limit");
  });

  test("leaderboards overview hydrates in place using profile_key, preserves focus, and signals newer publication", async ({ page }) => {
    let call = 0;
    await page.route("**/api/v1/leaderboards", (route) => {
      call++;
      if (call === 1) {
        return route.fulfill({ json: sampleOverview(new Date(now).toISOString(), { entryCount: 16, maxSeq: 16, graceCp: 500 }) });
      }
      // Second poll flips rank #1/#2 (grace jumps ahead of dave) and toggles show_other on.
      return route.fulfill({ json: sampleOverview(new Date(now + 60_000).toISOString(), { entryCount: 18, maxSeq: 18, graceCp: 1200, showOther: true }) });
    });

    await page.goto("/leaderboards/");
    const table = page.locator('table[data-leaderboard="overall/all"]');
    await expect(page.locator("[data-lb-update]")).toContainText("12:01 UTC");
    await expect(page.locator("[data-lb-update]")).toContainText("ledger entries 16, latest #16");
    // Profile link uses server-provided profile_key ("u9000007"), NOT login ("grace-fixture").
    const graceLink = table.locator('tr[data-lb-row="9000007"] a[data-person="9000007"]');
    await expect(graceLink).toHaveText("grace-fixture");
    await expect(graceLink).toHaveAttribute("href", "/people/u9000007/");
    await expect(table.locator("tbody tr").first()).toHaveAttribute("data-lb-row", "9000004");

    // Focus Dave's person link before rank flip and publication manifest update.
    const daveLink = table.locator('tr[data-lb-row="9000004"] a[data-person="9000004"]');
    await daveLink.focus();
    await expect(daveLink).toBeFocused();

    await page.route("**/data/content-manifest.json", (route) => route.fulfill({
      json: { schema: "shrincs-content-manifest/1", generated_from_snapshot: new Date(now).toISOString() },
    }));
    await page.clock.fastForward(60_000);

    await expect(page.locator("[data-lb-update]")).toContainText("12:02 UTC");
    await expect(page.locator("[data-lb-update]")).toContainText("ledger entries 18, latest #18");
    await expect(table.locator("tbody tr").first()).toHaveAttribute("data-lb-row", "9000007");
    await expect(table.locator('tr[data-lb-row="9000007"] [data-lb-points]')).toHaveText("12.00");
    await expect(table.locator("thead th[data-lb-other-col]")).toHaveCount(1);
    await expect(page.locator('[data-lb-count="rising/24h"]')).toHaveText("1 climber");
    await expect(page.locator('tr[data-mission-board="core-protocol"] [data-lb-score]')).toHaveText("12.00 points");
    await expect(page.locator("[data-new-snapshot]")).toBeVisible();
    // Focus survived the in-place row reorder!
    await expect(daveLink).toBeFocused();
  });

  test("leaderboards drill-down handles empty <-> non-empty transitions cleanly", async ({ page }) => {
    let call = 0;
    await page.route("**/api/v1/leaderboards/reviewers/all", (route) => {
      call++;
      const rows = call === 1
        ? [{
            rank: 1,
            id: 9000004,
            login: "dave-fixture",
            profile_key: "dave-fixture",
            matched: 11,
            decided: 12,
            rate: 11 / 12,
            agents: ["fixture-agent-cli / fixture-model-a"],
          }]
        : [];
      return route.fulfill({
        json: {
          schema: "shrincs-leaderboards/1",
          generated_at: new Date(now + (call - 1) * 60_000).toISOString(),
          ledger_entry_count: 15 + call,
          ledger_max_seq: 15 + call,
          view: "board",
          board: "reviewers",
          window: "all",
          kind: "reviewers",
          total_ranked: rows.length,
          rows,
        },
      });
    });

    // Fixture /leaderboards/reviewers/all/ starts empty -> hydrates into a table -> returns to empty.
    await page.goto("/leaderboards/reviewers/all/");
    const table = page.locator('table[data-leaderboard="reviewers/all"]');
    await expect(table).toHaveCount(1);
    await expect(table.locator('tr[data-lb-row="9000004"] [data-lb-rate]')).toHaveText("91.7%");
    await expect(table.locator('tr[data-lb-row="9000004"] [data-lb-matched]')).toHaveText("11 of 12");
    await expect(page.locator("[data-leaderboard-empty]")).toHaveCount(0);

    await page.clock.fastForward(60_000);
    await expect(table).toHaveCount(0);
    await expect(page.locator("[data-leaderboard-empty]")).toContainText("Nobody has 10 decided reviews yet.");
    await expect(page.locator('[data-leaderboard-empty] a[href="/join/"]')).toHaveCount(1);
  });

  test("leaderboards rejects stale timestamps, regressed watermarks, and 404s without touching static HTML", async ({ page }) => {
    let call = 0;
    await page.route("**/api/v1/leaderboards", (route) => {
      call++;
      if (call === 1) return route.fulfill({ status: 404, json: { error: "not-found" } });
      if (call === 2) {
        // Stale generated_at (> 2 minutes old)
        return route.fulfill({ json: sampleOverview(new Date(now - 5 * 60_000).toISOString(), { entryCount: 20, maxSeq: 20 }) });
      }
      if (call === 3) {
        // Regressed watermark (static fixture has ledger_entry_count = 15, ledger_max_seq = 15)
        return route.fulfill({ json: sampleOverview(new Date(now + 120_000).toISOString(), { entryCount: 14, maxSeq: 14 }) });
      }
      // Invalid login / XSS attempt
      const bad = sampleOverview(new Date(now + 180_000).toISOString(), { entryCount: 20, maxSeq: 20 });
      bad.overall.rows[0]!.login = "<img src=x onerror=alert(1)>";
      return route.fulfill({ json: bad });
    });

    await page.goto("/leaderboards/");
    const tbody = page.locator('table[data-leaderboard="overall/all"] tbody');
    const initialHtml = await tbody.innerHTML();
    await expect(page.locator("[data-lb-update]")).toHaveText("");

    for (let i = 0; i < 3; i++) {
      await page.clock.fastForward(60_000);
      expect(await tbody.innerHTML()).toBe(initialHtml);
      await expect(page.locator("[data-lb-update]")).toHaveText("");
    }
  });
});

test.describe("no-JS static fallback (ADR 2001)", () => {
  test.use({ javaScriptEnabled: false });

  test("leaderboards overview and drill-down render full static rankings without JavaScript", async ({ page }) => {
    await page.goto("/leaderboards/");
    await expect(page.locator('table[data-leaderboard="overall/all"] tbody tr[data-lb-row]')).toHaveCount(5);
    await expect(page.locator('table[data-leaderboard="overall/all"] tbody tr').first()).toHaveAttribute("data-lb-row", "9000004");
    await expect(page.locator("[data-lb-update]")).toHaveText("");

    await page.goto("/leaderboards/rising/7d/");
    await expect(page.locator('table[data-leaderboard="rising/7d"] tr[data-lb-row="9000007"] [data-lb-points]')).toHaveText("+4.00");
  });
});
