import { expect, test } from "@playwright/test";

function mockLivePayload(seq: number) {
  const baseMs = Date.parse("2026-12-14T15:30:00.000Z") + seq * 5_000;
  const nowIso = new Date(baseMs).toISOString();
  const buckets = Array.from({ length: 12 }, (_, i) => ({
    start: new Date(baseMs - (12 - i) * 300_000).toISOString(),
    end: new Date(baseMs - (11 - i) * 300_000).toISOString(),
    claims: i % 3 + 1,
    fulfilled: i % 2,
    merges: i === 11 ? 2 + seq : i % 2,
    submissions: i % 3,
    settlements: i % 2 + 1,
    deliveries: (i + 1) * 2,
    auto_reviews: i % 2,
  }));

  const win = (mult: number) => ({
    leases_claimed: 3 * mult + seq,
    leases_fulfilled: 2 * mult,
    leases_released: mult,
    leases_expired: 0,
    prs_merged: 2 * mult + seq,
    submissions: 3 * mult,
    ledger_entries: 4 * mult,
    points_awarded: 80 * mult,
    webhook_deliveries: 10 * mult,
    auto_reviews_done: 2 * mult,
    audit_events: 15 * mult,
  });

  return {
    schema: "shrincs-live-status/1",
    generated_at: nowIso,
    service: {
      mode: "normal",
      components: [
        { name: "task-api", state: "ok" },
        { name: "leasing", state: "ok" },
        { name: "content-sync", state: "ok" },
        { name: "auto-review", state: "ok" },
      ],
      pauses: [],
      started_at: "2026-12-14T11:00:00.000Z",
      uptime_seconds: 16200 + seq * 5,
      release: "747ba475d",
      protocol_version: "0.1.0",
      memory: { rss_mb: 148.4, heap_used_mb: 61.2, heap_total_mb: 96.0 },
      content_sync: {
        enabled: true,
        latest_sha: "00c7473bc0123456789abcdef0123456789abcde",
        latest_at: "2026-12-14T15:29:10.000Z",
        age_seconds: 50 + seq * 5,
        last_outcome: "imported",
      },
      audit: {
        total_entries: 42150 + seq,
        latest_at: nowIso,
        age_seconds: 2,
      },
    },
    throughput: {
      windows: { "5m": win(1), "15m": win(3), "1h": win(10), "24h": win(90) },
      buckets_5m: buckets,
      budgets: {
        auto_review: { enabled: true, day_usd: 14.5, day_cap_usd: 2000, month_usd: 312.8, month_cap_usd: 30000 },
        bug_reports_today: { day: "2026-12-14", new_issues: 2, new_issue_cap: 60, plus_ones: 1, manual_fallbacks: 0 },
      },
    },
    queues: {
      tasks: {
        open_tasks: 48,
        open_slots: 64,
        active_leases: 19,
        backlog_tasks: 410,
        kinds: [
          { kind: "area-review", open_tasks: 12, open_slots: 24, unbounded_tasks: 0, active_leases: 7, backlog_tasks: 0 },
          { kind: "lead-research", open_tasks: 36, open_slots: 40, unbounded_tasks: 0, active_leases: 12, backlog_tasks: 410 },
        ],
      },
      task_window: { enabled: true, size: 80, refill_below: 40, kinds: ["lead-research"], on_offer: 36, active: 48, backlog: 410 },
      prs: { open_total: 14, open_healthy: 12, open_failing: 2, open_blocking: 1 },
      intake: { pending: 1, rejected: 0, withdrawn: 0 },
      auto_review: { queued: 3, dispatched: 2, done: 184, failed: 1, backlog: 0, max_in_flight: 20 },
      question_reviews: { pending: 1, max_pending: 500 },
    },
    stuck: {
      summary: { total_attention: 6, blocking_count: 1, categories_flagged: 5 },
      failing_prs: {
        count: 2,
        blocking_count: 1,
        items: [
          {
            pr: 23450,
            pr_url: "https://github.com/shrincsnet/shrincs.review/pull/23450",
            author_login: "alice-fixture",
            lease: "LSE-000501",
            task: "TASK-000001",
            failing_since: "2026-12-13T10:00:00.000Z",
            age_minutes: 1770,
            blocks_leasing: true,
          },
        ],
      },
      stale_leases: {
        count: 1,
        overdue_count: 0,
        items: [
          {
            id: "LSE-000612",
            task: "TASK-000001",
            kind: "area-review",
            holder_login: "erin-fixture",
            reason: "no-progress",
            issued_at: "2026-12-14T13:30:00.000Z",
            last_heartbeat_at: "2026-12-14T15:25:00.000Z",
            expires_at: "2026-12-14T17:30:00.000Z",
            heartbeat_age_minutes: 5,
            expires_in_minutes: 120,
            stuck_since: "2026-12-14T14:30:00.000Z",
            release_at: "2026-12-14T16:00:00.000Z",
            has_submission: false,
          },
        ],
      },
      auto_review: {
        failed_count: 1,
        stalled_dispatched_count: 0,
        provisional_unconfirmed_count: 1,
        prover_unverified_count: 0,
        failed_jobs: [
          {
            id: "ARJ-1234567890abcdef",
            object: "FND-000002",
            kind: "finding",
            state: "auto-review-failed",
            updated_at: "2026-12-14T15:10:00.000Z",
            age_minutes: 20,
            error_kind: "timeout",
          },
        ],
        awaiting_confirmation: [
          {
            object: "FND-000001",
            kind: "finding",
            verdict: "verified",
            severity: "high",
            confidence: 0.94,
            model: "claude",
            at: "2026-12-14T14:00:00.000Z",
            age_minutes: 90,
          },
        ],
        awaiting_prover: [],
      },
      pending_questions: {
        count: 1,
        oldest_age_minutes: 42,
        items: [
          {
            id: "QST-000001",
            title: "Can tree height configuration exceed the verifier stack limit?",
            author_login: "alice-fixture",
            queued_at: "2026-12-14T14:48:00.000Z",
            age_minutes: 42,
          },
        ],
      },
      aging_intake: {
        total_in_intake: 1,
        aging_count: 1,
        items: [
          {
            id: "FND-000090",
            pr: 23499,
            pr_url: "https://github.com/shrincsnet/shrincs.review/pull/23499",
            title: "Boundary check off-by-one in hypertree index parser",
            claimed_severity: "high",
            author_login: "erin-fixture",
            received_at: "2026-12-14T14:15:00.000Z",
            age_minutes: 75,
            pr_failing: false,
          },
        ],
      },
      open_reports: { count: 0, items: [] },
    },
    recent_events: [
      {
        seq: 42150 + seq,
        at: nowIso,
        actor: "alice-fixture",
        op: "lease.issue",
        object: "TASK-000001",
        new_state: "active",
      },
    ],
  };
}

test.describe("live status and stuck-work triage monitor", () => {
  test("/status/live/ renders static snapshot baseline cleanly with JavaScript disabled", async ({ page, javaScriptEnabled }) => {
    test.skip(javaScriptEnabled, "checks progressive-enhancement no-JS baseline");
    const res = await page.goto("/status/live/");
    expect(res?.status()).toBe(200);
    await expect(page.locator("main h1")).toHaveText("Live status and triage");
    await expect(page.locator("[data-kpi='work'] [data-live-work-headline]")).toContainText("active lease");
    await expect(page.locator("[data-kpi='latency'] [data-kpi-tag]")).toContainText("waiting");
    await expect(page.locator("[data-kpi='latency'] [data-kpi-tag]")).not.toContainText("100% ok");
    await expect(page.locator("[data-live-rtt-sub]")).toHaveText("Waiting for first poll");
  });

  test("/status/live/ updates the poll uptime badge when the first poll fails (#89762)", async ({ page, javaScriptEnabled }) => {
    test.skip(!javaScriptEnabled, "live polling requires JS");
    await page.route("**/api/v1/status/live", async (route) => {
      await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) });
    });
    const res = await page.goto("/status/live/");
    expect(res?.status()).toBe(200);
    await expect(page.locator("[data-kpi='latency'] [data-kpi-tag]")).toContainText("0% ok");
    await expect(page.locator("[data-kpi='latency']")).toHaveAttribute("data-alert", "blocking");
    await expect(page.locator("[data-live-rtt-sub]")).toContainText("0 of 1 poll ok");
  });

  test("/status/live/ polls live telemetry, renders CSP-safe SVG charts and direct triage links, and filters categories", async ({ page, javaScriptEnabled }) => {
    test.skip(!javaScriptEnabled, "live polling requires JS");
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });

    let calls = 0;
    await page.route("**/data/api-manifest.json", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ exported_at: new Date().toISOString(), audit: { chain_ok: true } }),
      });
    });
    await page.route("**/api/v1/status/live", async (route) => {
      calls++;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(mockLivePayload(calls)),
      });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    const res = await page.goto("/status/live/");
    expect(res?.status()).toBe(200);

    // First poll populates KPIs, SVG latency sparkline, 60m SVG histograms, and triage cards
    await expect(page.locator("[data-live-uptime]")).toHaveText("4h 30m 5s");
    await expect(page.locator("[data-live-triage-total]")).toHaveText("6 items");
    await expect(page.locator("[data-live-tp-headline]")).toHaveText("21 merged / 1h");
    await expect(page.locator("[data-spark-latency] svg rect")).toHaveCount(1);
    await expect(page.locator("[data-chart='merges'] svg")).toHaveCount(1);

    // Direct actionable links for triage
    await expect(page.locator("[data-triage-card='failing-prs'] a[href='https://github.com/shrincsnet/shrincs.review/pull/23450']")).toHaveText("PR #23450");
    await expect(page.locator("[data-triage-card='stale-leases'] a[href='/node/TASK-000001/']")).toHaveText("TASK-000001");
    await expect(page.locator("[data-triage-card='auto-review'] a[href='/findings/FND-000002/']")).toHaveText("FND-000002");
    await expect(page.locator("[data-triage-card='aging-intake'] a[href='/findings/FND-000090/']")).toHaveText("FND-000090");

    // Manual Refresh now triggers poll #2 and appends a second latency bar
    await page.locator("[data-live-refresh]").click();
    await expect(page.locator("[data-live-uptime]")).toHaveText("4h 30m 10s");
    await expect(page.locator("[data-spark-latency] svg rect")).toHaveCount(2);

    // Category filter isolates a single triage queue and restores all
    await page.locator("[data-triage-filter='stale-leases']").click();
    await expect(page.locator("[data-triage-card='stale-leases']")).toBeVisible();
    await expect(page.locator("[data-triage-card='failing-prs']")).toBeHidden();
    await page.locator("[data-triage-filter='all']").click();
    await expect(page.locator("[data-triage-card='failing-prs']")).toBeVisible();

    // Pause / Resume toggle works and every button meets the 44px tap target minimum
    const pauseBtn = page.locator("[data-live-pause]");
    expect((await pauseBtn.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await pauseBtn.click();
    await expect(pauseBtn).toHaveText("Resume");
    await expect(pauseBtn).toHaveAttribute("aria-pressed", "true");

    // Zero inline style attributes anywhere in main (strict CSP invariant)
    expect(await page.locator("main [style]").count()).toBe(0);
    expect(errors).toEqual([]);

    // Phone width (390px): zero horizontal scroll overflow even with populated triage cards & SVG charts
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test("/status/ updates its inline live strip and embedded triage summary when the live API answers", async ({ page, javaScriptEnabled }) => {
    test.skip(!javaScriptEnabled, "live polling requires JS");
    await page.route("**/api/v1/status/live", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(mockLivePayload(1)),
      });
    });
    await page.goto("/status/");
    await expect(page.locator("[data-status-live-strip]")).toContainText("uptime 4h 30m 5s");
    await expect(page.locator("[data-status-live-strip] a[data-live-monitor-link]")).toHaveAttribute("href", "/status/live/");
    await expect(page.locator("section[aria-labelledby='live-ops-h'] [data-triage-card='failing-prs']")).toContainText("PR #23450");
  });

  test("/status/live/ surfaces degraded components, write overload, and auto-review budget caps", async ({ page, javaScriptEnabled }) => {
    test.skip(!javaScriptEnabled, "live polling requires JS");
    const degraded = mockLivePayload(1);
    degraded.service.components = [
      { name: "task-api", state: "degraded" },
      { name: "leasing", state: "degraded" },
      { name: "content-sync", state: "ok" },
      { name: "auto-review", state: "ok" },
    ];
    Object.assign(degraded.service, {
      write_overload: {
        since: "2026-12-14T15:29:50.000Z",
        until: "2026-12-14T15:30:35.000Z",
        refusals_1m: 3,
        refusals_5m: 5,
        retry_after: 15,
        waiting: 2,
        saturated: true,
      },
    });
    Object.assign(degraded.throughput.budgets.auto_review, { capped: "day-cap" });

    await page.route("**/api/v1/status/live", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(degraded),
      });
    });

    await page.goto("/status/live/");
    await expect(page.locator("[data-kpi='service']")).toHaveAttribute("data-alert", "blocking");
    await expect(page.locator("[data-kpi='service'] [data-kpi-tag]")).toContainText("degraded");
    await expect(page.locator("[data-live-service-sub]")).toContainText("writes overloaded: 5 refusals/5m, retry 15s");
    await expect(page.locator("[data-live-sync-sub]")).toContainText("(day-cap)");
    await expect(page.locator("[data-live-queues]")).toContainText("capped (day-cap)");
  });
});
